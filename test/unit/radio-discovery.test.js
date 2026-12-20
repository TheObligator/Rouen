"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDiscovery } = require("../../lib/radio-discovery");
const { settings } = require("../../lib/radio-tuning");
const { createRadioMemory } = require("../../lib/radio-memory");

function fixture() {
  const events = [];
  const track = (id, title, artist) => ({ queue_item_id: id, image_key: title, three_line: { line3: title, line2: artist } });
  const queue = [track(1, "Record", "New"), track(2, "Record", "Guest"), track(3, "Next", "Known")];
  const opts = {
    blocks: () => [], save: keys => { events.push(keys); return true; },
    key: a => a.title + "/" + a.subtitle, zone: () => ({ now_playing: queue[0] }),
    queue: async () => queue, active: () => false, byImage: () => null,
    transport: () => ({ play_from_here: (_, id, done) => { events.push(id); done(); },
      control: (_, op, done) => { events.push(op); done(); } }),
    remove: async (_, ids) => { events.push(ids); return { ok: true }; },
    tune: () => settings({ discovery: 100 }), pool: () => [{ title: "Next", subtitle: "Known" }],
    flagged: async () => false, profile: () => "me", ready: () => true, seeds: () => [{ name: "Known" }],
    mbid: async () => "seed", canon: n => n, library: () => new Set(["Known"]), excluded: () => new Set(),
    similar: async () => ["Known", "New"].map(name => ({ name, seed: "seed", mbid: name, score: 1 })),
    resolve: async artist => ({ title: "Record", artist, service: "tidal" }),
    memory: () => createRadioMemory({ load: () => null, save() {} }), recent: () => new Set(), listenKey: a => a.title,
  };
  const body = { zone: "z", title: "Record", artist: "New" };
  return { opts, body, events, queue };
}

test("discovery excludes owned artists and permanently excluded records even at 100%", async () => {
  const { opts, body, events } = fixture();
  const radio = createDiscovery(opts);
  assert.equal((await radio.pick("z")).subtitle, "New");
  await radio.act({ ...body, action: "remove" });
  assert.deepEqual(events, [["Record/New"], [2], 3]);
  opts.blocks = () => events[0];
  assert.equal((await createDiscovery(opts).pick("z")).title, "Next");
});

test("skip crosses a guest track and leaves the album eligible", async () => {
  const { opts, body, events } = fixture();
  const radio = createDiscovery(opts);
  await radio.act({ ...body, action: "skip" });
  assert.deepEqual(events, [3]);
  assert.equal((await radio.pick("z")).title, "Record");
});

test("stale requests and failed persistence cannot edit the queue", async () => {
  const { opts, body, events } = fixture();
  opts.save = () => false;
  const radio = createDiscovery(opts);
  await assert.rejects(radio.act({ ...body, action: "remove", artist: "Other" }), /changed/);
  await assert.rejects(radio.act({ ...body, action: "remove" }), /save/);
  assert.deepEqual(events, []);
});

test("skip queues one different library album when radio is off", async () => {
  const { opts, body, events, queue } = fixture();
  const next = queue.pop();
  opts.pool = () => [{ title: "Record", subtitle: "New" }, { title: "Next", subtitle: "Known" }];
  opts.playAlbumByOffset = (_, zone, mode, track, candidate, valid) => {
    assert.equal(mode, "queue");
    assert.equal(candidate.title, "Next");
    assert.ok(valid());
    queue.push(next);
  };
  opts.seeds = () => [];
  const radio = createDiscovery(opts);
  await radio.act({ ...body, action: "skip" });
  assert.deepEqual(events, [3]);
  opts.pool = () => [{ title: "Next", subtitle: "Known" }];
  assert.equal((await radio.pick("z")).title, "Next");
});

test("AI labels exclude discoveries only, including a later comment on the same artist", async () => {
  const { opts } = fixture();
  opts.similar = async () => [{ name: "New", mbid: "n", score: 1 },
    { name: "New", mbid: "n", score: 2, comment: "AI-generated metal band" }];
  let calls = 0;
  opts.resolve = async artist => { calls++; return { title: "Songs made with Suno", artist }; };
  const radio = createDiscovery(opts);
  assert.equal((await radio.pick("z")).title, "Next");
  assert.equal(calls, 0);
  opts.similar = async () => [{ name: "New", mbid: "n", score: 1 }];
  opts.flagged = async () => true;
  assert.equal((await radio.pick("z")).title, "Next");
  assert.equal(calls, 0);
  opts.flagged = async () => false;
  assert.equal((await radio.pick("z")).title, "Next");
  assert.equal(calls, 1);
});

test("artist screen uses positive tags, caches by ID, and retries an incomplete lookup", async () => {
  const { artistScreen, generated, artistFlagged } = require("../../lib/radio-ai");
  const cache = new Map();
  let calls = 0;
  const screen = artistScreen({ get: key => cache.get(key), put: (k, v) => cache.set(k, v),
    read: async id => ++calls === 1 ? {} : { id, tags: [{ name: "AI music", count: 1 }] } });
  await assert.rejects(screen("a"), /unavailable/);
  assert.equal(await screen("a"), true);
  assert.equal(await screen("a"), true);
  assert.equal(calls, 2);
  assert.equal(artistFlagged({ tags: [{ name: "suno", count: -1 }] }), false);
  for (const name of ["Ai", "Aimee Mann", "Not AI-generated", "No AI music", "Not generated by AI", "not made with Suno", "AI-generated cover art", "Human After All"]) assert.equal(generated(name), false);
  for (const name of ["AI‑generated", "A.I.-generated", "A.I. artist", "Music composed by artificial intelligence"]) assert.equal(generated(name), true);
});

test("a failed artist screen never lets an unchecked discovery through", async () => {
  const { opts } = fixture();
  opts.flagged = async () => { throw new Error("offline"); };
  let calls = 0;
  opts.resolve = async () => { calls++; };
  assert.equal((await createDiscovery(opts).pick("z")).title, "Next");
  assert.equal(calls, 0);
});

test("skip leaves the current song alone without an alternative", async () => {
  const { opts, body, events, queue } = fixture();
  queue.pop();
  opts.pool = () => [{ title: "Record", subtitle: "New" }];
  await assert.rejects(createDiscovery(opts).act({ ...body, action: "skip" }), /No next album/);
  assert.deepEqual(events, []);
});

test("ban skips only the confirmed song, never its successor", async () => {
  const { opts, body, events, queue } = fixture();
  queue[0].three_line.line1 = "Song";
  const request = { ...body, action: "ban", song: "Song" };
  opts.marks = { banTrack: async () => ({ ok: true }) };
  const radio = createDiscovery(opts);
  await radio.act(request);
  opts.marks.banTrack = async () => { queue[0].queue_item_id++; return { ok: true }; };
  await radio.act(request);
  await assert.rejects(radio.act({ ...request, song: "Other" }), /Song changed/);
  assert.deepEqual(events, ["next"]);
});
