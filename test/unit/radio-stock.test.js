"use strict";
// Random Album Radio's discoveries found ahead of time (lib/radio-stock.js, 2.1.1-t81). On the owner's server
// discovery was set to 25% and never once played: every look was given 4.5 s, and MusicBrainz alone took longer.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStock, STOCK, RETRY_MS, LOOK_MS } = require("../../lib/radio-stock");

const settle = async () => { for (let i = 0; i < 400; i++) await Promise.resolve(); };
const tune = { discovery: 25, distance: 50 };

function fixture(over = {}) {
  const disk = over.disk || new Map(), logs = [], calls = { mbid: 0, resolve: [], flagged: 0 };
  const names = over.names || Array.from({ length: 40 }, (_, i) => "New " + i);
  const state = { at: 1e12, owned: new Set(["Mine"]), excluded: new Set(), blocked: new Set(), played: new Set(), profile: "1", ready: true };
  const d = {
    now: () => state.at, log: l => logs.push(l), get: k => disk.get(k) ?? null, put: (k, v) => disk.set(k, structuredClone(v)),
    tune: () => tune, profile: () => state.profile, ready: () => state.ready, seeds: () => [{ name: "Mine" }],
    mbid: async () => { calls.mbid++; return "seed"; }, canon: n => n, excluded: () => state.excluded, library: () => state.owned,
    similar: async () => names.map((name, i) => ({ name, mbid: name, seed: "seed", score: 1000 - i })),
    flagged: async () => { calls.flagged++; return false; },
    resolve: async name => { calls.resolve.push(name); return { title: "Album of " + name, artist: name, service: "tidal" }; },
    key: a => a.title, memory: () => ({ playedAt: k => (state.played.has(k) ? 1 : null) }), ...over.d,
  };
  return { stock: createStock(d, a => !state.blocked.has(a.title)), d, state, disk, logs, calls };
}

test("a MusicBrainz slower than radio's wait still gives the next pick a new artist", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = ms => new Promise(resolve => { setTimeout(resolve, ms); });
  const f = fixture({ d: { mbid: async () => { await slow(8000); return "seed"; } } });
  f.stock.prepare("z");
  const early = f.stock.take("z", tune);
  await settle(); t.mock.timers.tick(4500); await settle();
  assert.equal(await early, null);
  assert.match(f.logs.at(-1), /picking from the library: still looking/);
  t.mock.timers.tick(3500); await settle();
  const pick = await f.stock.take("z", tune);
  assert.match(pick.subtitle, /^New /);
  assert.equal(pick.offset, -1);
  assert.equal(pick.service, "tidal");
});

test("a busy MusicBrainz is asked again later, and the log says why meanwhile", async () => {
  let busy = true;
  const f = fixture({ d: { mbid: async () => (busy ? null : "seed") } });
  assert.equal(await f.stock.take("z", tune), null);
  assert.match(f.logs.at(-1), /could be identified on MusicBrainz/);
  busy = false;
  f.stock.prepare("z"); await settle();
  assert.equal(f.calls.resolve.length, 0, "not hammered");
  f.state.at += RETRY_MS;
  f.stock.prepare("z"); await settle();
  assert.ok(await f.stock.take("z", tune));
});

test("the shelf stops at its size, survives a restart, and never hands out one artist twice", async () => {
  const f = fixture();
  f.stock.prepare("z"); await settle();
  assert.equal(f.calls.resolve.length, STOCK);
  f.state.at += Math.max(LOOK_MS, RETRY_MS);
  f.stock.prepare("z"); await settle();
  assert.equal(f.calls.resolve.length, STOCK, "full: nothing asked");
  const again = fixture({ disk: f.disk });
  const seen = new Set();
  for (let i = 0; i < STOCK * 3; i++) {
    again.state.at += RETRY_MS;
    seen.add((await again.stock.take("z", tune)).subtitle);
  }
  assert.equal(seen.size, STOCK * 3);
});

test("a shelf that is full asks nothing of MusicBrainz after a restart", async () => {
  const f = fixture();
  f.stock.prepare("z"); await settle();
  const again = fixture({ disk: f.disk });
  assert.ok(await again.stock.take("z", tune));
  assert.equal(again.calls.mbid, 0);
});

test("one bought, removed, refused or played since it was found is not offered", async () => {
  for (const change of [(s, x) => s.owned.add(x.canon), (s, x) => s.excluded.add(x.canon), (s, x) => s.blocked.add(x.title), (s, x) => s.played.add(x.title)]) {
    const f = fixture();
    f.stock.prepare("z"); await settle();
    const kept = f.disk.get("radio-stock:1");
    change(f.state, kept[0]);
    assert.equal((await f.stock.take("z", tune)).title, kept[1].title);
  }
});

test("the nearest artists having no album doesn't end it: later looks go further out", async () => {
  const f = fixture({ d: { resolve: async name => (Number(name.slice(4)) < 20 ? null : { title: "Album of " + name, artist: name, service: "qobuz" }) } });
  assert.equal(await f.stock.take("z", tune), null);
  const pick = await f.stock.take("z", tune);
  assert.ok(Number(pick.subtitle.slice(4)) >= 20);
});

test("an unscreened artist is never kept, and a site that is down stops the look", async () => {
  let asked = 0;
  const f = fixture({ d: { flagged: async () => { asked++; throw new Error("HTTP 503"); } } });
  assert.equal(await f.stock.take("z", tune), null);
  assert.equal(asked, 3);
  assert.equal(f.calls.resolve.length, 0);
  assert.match(f.logs.at(-1), /HTTP 503/);
});

test("Guest and a server with no streaming search say so", async () => {
  const f = fixture();
  f.state.profile = null;
  assert.equal(await f.stock.take("z", tune), null);
  assert.match(f.logs.at(-1), /Guest/);
  f.state.profile = "1"; f.state.ready = false;
  assert.equal(await f.stock.take("z", tune), null);
  assert.match(f.logs.at(-1), /not ready/);
  assert.equal(f.calls.mbid, 0);
});

test("a similar-artists failure is not kept as an artist nobody is like", async () => {
  const { loadIndexFunctions } = require("../lib/extract");
  const kept = new Map(), good = { mbid: "n", name: "New", score: 1, seed: "b" };
  let fail = true;
  const F = loadIndexFunctions(["smartSimilarRows"], {
    console: { error() {} }, smartSimilarTtlMs: () => 1, smartCacheGet: k => kept.get(k) ?? null, smartCacheSet: (k, v) => kept.set(k, v),
    discovery: { similarArtistsBatched: async (ids, o) => { if (!fail) return [good]; o.onError(new Error("HTTP 502"), ids); return []; } },
  });
  assert.deepEqual(await F.smartSimilarRows(["b"]), []);
  assert.equal(kept.size, 0);
  fail = false;
  assert.deepEqual(await F.smartSimilarRows(["b"]), [good]);
  assert.deepEqual(kept.get("sim:b"), [good]);
});

test("too many requests stops the look at once, and for an hour", async () => {
  let asked = 0;
  const f = fixture({ d: { resolve: async () => { asked++; throw Object.assign(new Error("slow down"), { code: 429 }); } } });
  assert.equal(await f.stock.take("z", tune), null);
  f.state.at += RETRY_MS;
  f.stock.prepare("z"); await settle();
  assert.equal(await f.stock.take("z", tune), null);
  assert.equal(asked, 1);
  f.state.at += 60 * 60 * 1000;
  await f.stock.take("z", tune);
  assert.equal(asked, 2);
});

test("no search is made when the Roon connection is short of room, and a shelf already full still plays", async () => {
  let room = 40000;
  const f = fixture({ d: { room: () => room } });
  assert.equal(await f.stock.take("z", tune), null);
  assert.match(f.logs.at(-1), /short of room/);
  assert.equal(f.calls.mbid + f.calls.resolve.length, 0);
  room = 60000;
  assert.ok(await f.stock.take("z", tune));
  room = 40000;
  assert.ok(await f.stock.take("z", tune));
});

test("two artists of one name on MusicBrainz take one place", async () => {
  const f = fixture({ d: { similar: async () => ["a", "b", "c"].map(mbid => ({ name: "Twin", mbid, seed: "seed", score: 1 })) } });
  await f.stock.take("z", tune);
  assert.equal(f.calls.resolve.length, 1);
});

test("index.js: a Guest zone has no discoveries, and radio's search is told from a miss", () => {
  const { indexSource } = require("../lib/extract");
  const src = indexSource();
  assert.match(src, /profile: id => profiles\.picksOf\(profiles\.whose\(id\) \|\| GUEST\)/);
  assert.match(src, /resolve: name => pickAlbums\.find\(name, \{ radio: true \}\)/);
});

test("a waiting pick is given the first album found, not kept for the shelf to fill", async () => {
  let n = 0;
  const f = fixture({ d: { resolve: async name => (n++ ? new Promise(() => {}) : { title: "First", artist: name, service: "tidal" }) } });
  assert.equal((await f.stock.take("z", tune)).title, "First");
});

test("a background look that finds nothing says why, once until it changes", async () => {
  const f = fixture();
  const again = async () => { f.state.at += RETRY_MS; f.stock.prepare("z"); await settle(); };
  f.state.ready = false;
  await again(); await again();
  assert.deepEqual(f.logs, ["[radio] discovery not ready: Roon's streaming search is not ready"]);
  f.state.ready = true;
  f.d.seeds = () => [];
  await again(); await again();
  assert.match(f.logs.at(-1), /no track by an artist in your library has been played through lately/);
  f.d.seeds = () => { throw new Error("no such table"); };
  await again();
  assert.match(f.logs.at(-1), /not ready: no such table/);
  assert.equal(f.logs.length, 3);
});

test("the first track played through is looked from at the next one, without the wait of a look that asked a site", async () => {
  const f = fixture();
  let seeds = [];
  f.d.seeds = () => seeds;
  f.stock.prepare("z"); await settle();
  assert.equal(f.calls.mbid, 0);
  seeds = [{ name: "Mine" }];
  f.state.at += LOOK_MS;
  f.stock.prepare("z"); await settle();
  assert.equal(f.calls.resolve.length, STOCK);
});

test("two zones with different reasons say each once", async () => {
  const f = fixture({ d: { profile: z => (z === "guest" ? null : "1"), seeds: () => [] } });
  for (let i = 0; i < 3; i++) {
    f.state.at += RETRY_MS;
    f.stock.prepare("guest"); f.stock.prepare("z"); await settle();
  }
  assert.equal(f.logs.length, 2);
});
