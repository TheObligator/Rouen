"use strict";
// 2.1.1-t90 (dev/design/queue-transfer.md §2.4): coming home when nothing saw it. On 2027-01-01 Android closed the app
// on the way home; the phone was next opened at home, rejoining Roon. Roon's logs of that month: 248 of 257 rejoins were
// announced as stopped with nothing queued while Roon held the whole queue, and every transfer of such a queue worked.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHandover, mountHandover } = require("../../lib/phone/handover");
const { createKeptQueue } = require("../../lib/phone/kept-queue");
const { createZoneLive } = require("../../lib/zone-live");
const { createListening } = require("../../lib/listening/listening");
const { createScrobbler } = require("../../lib/listening/scrobble");
const DEV = "a".repeat(32);
const np = (t) => ({ three_line: { line1: t, line3: "Album" } });

/** A phone back in Roon said to be empty, and the PC with its old queue. `shows`: after how many waits the queue is seen;
 * `fresh`: only a fresh read of Roon's zones shows it. */
function rig({ shows = 2, fresh = 0, kept = true, heard = 0, home = "", during, name = "PC", inn = true } = {}) {
  let t = 1_000_000, waits = 0, reads = 0;
  const api = { waits: () => waits, reads: () => reads, hello: () => null,
    phones: [{ device_id: DEV, name: "Phone", quality: "opus", online: true }] };
  const asked = [], logs = [];
  const held = { state: "paused", now_playing: np("Isis And Osiris"), queue_items_remaining: 16 };
  const zones = {
    pc: { zone_id: "pc", display_name: "PC", state: "paused", now_playing: np("Month of May"), queue_items_remaining: 7 },
    phone: { zone_id: "phone", display_name: "Rouen Phone", state: "stopped", queue_items_remaining: 0, outputs: [{ output_id: "out" }] },
  };
  const see = () => { if (kept && zones.phone?.state === "stopped") Object.assign(zones.phone, held); };
  const sleep = async (ms) => { t += ms; waits++; if (!fresh && waits === shows) see(); during?.(api, waits); };
  const zoneFor = () => zones.phone || null;
  const queue = createKeptQueue({ phone: zoneFor, sleep, refresh: async () => { reads++; if (fresh && reads >= fresh) see(); } });
  const h = createHandover({
    zones: () => zones, now: () => t, sleep, every: () => {}, log: (l) => logs.push(l), look: queue.look,
    heardElsewhere: (id, since) => { api.since = t - since; return id === "phone" ? heard : 0; },
    storage: { name, load: () => [], save() {} },
    devices: { zoneName: () => (api.phones.length ? "Rouen Phone" : null), zoneFor, containsPhone: (z) => z.zone_id === "phone",
      hello: (b) => api.hello(b), list: () => api.phones },
    settings: { load: () => ({ transferQueue: { homeZone: home, in: inn } }), save: () => true },
    control: (id, op, done) => { asked.push([op, id]); if (op === "pause" && zones[id].state === "playing") zones[id].state = "paused"; done(null); },
    transfer: (from, to, done) => { asked.push(["transfer", from, to]);
      Object.assign(zones[to], held); zones[from] = { ...zones[from], state: "stopped", now_playing: null, queue_items_remaining: 0 }; done(null); },
  });
  return Object.assign(api, { h, zones, asked, logs, held });
}
const moves = (r) => r.asked.filter((a) => a[0] === "transfer");

test("THE night: opened at home after the trip, the phone's queue goes to the PC though Roon first calls it empty", async () => {
  const r = rig();
  assert.deepEqual(await r.h.give(DEV, { late: true }), { status: 200, body: { moved: true, name: "PC" } });
  assert.deepEqual(moves(r), [["transfer", "phone", "pc"]]);
  assert.equal(r.zones.pc.now_playing.three_line.line1, "Isis And Osiris");
  assert.equal(r.zones.pc.state, "paused");
});

test("an arrival the app saw looks for the queue too; only a fresh read may show it", async () => {
  const r = rig({ fresh: 1 });
  assert.equal((await r.h.give(DEV)).body.moved, true);
  assert.equal(r.reads(), 1, "Roon is asked once");
  assert.equal((await rig({ fresh: 2 }).h.give(DEV)).body.moved, true, "Roon loading the queue slowly: asked again before giving up");
});

test("a phone with nothing at all is still said to have nothing, in a few seconds, and nothing is moved", async () => {
  const r = rig({ kept: false });
  assert.deepEqual((await r.h.give(DEV)).body, { none: true, why: "nothing is queued on Rouen Phone" });
  assert.ok(r.waits() * 250 <= 3000);
  assert.deepEqual(r.asked, []);
});

test("the phone leaving Roon while it is looked at: asked again, not taken for empty", async () => {
  const r = rig({ kept: false, during: (x) => { delete x.zones.phone; } });
  assert.equal((await r.h.give(DEV)).status, 503);
});

test("leaving home, a queue Roon kept on the phone is not replaced by the home zone's", async () => {
  const r = rig();
  assert.deepEqual((await r.h.take(DEV)).body, { none: true, why: "phone already has a queue" });
  assert.deepEqual(r.asked, []);
});

test("a late arrival never stops or moves music started on the phone; one the app saw pauses it, as before", async () => {
  const play = (x, n) => { if (n === 1) Object.assign(x.zones.phone, x.held, { state: "playing" }); };
  const r = rig({ during: play });
  assert.equal((await r.h.give(DEV, { late: true })).body.none, true);
  assert.deepEqual(r.asked, []);
  const pressed = rig({ during: (x, n) => { if (n === 1) x.h.explicitPlay("phone"); } });
  assert.equal((await pressed.h.give(DEV, { late: true })).body.none, true, "Play pressed, Roon still opening it");
  assert.deepEqual(pressed.asked, []);
  const seen = rig({ during: (x, n) => { if (n === 1) play(x, n); } });
  assert.equal((await seen.h.give(DEV)).body.moved, true);
});

test("a late arrival doesn't replace newer listening at home; trying the PC for a second is not that", async () => {
  const r = rig({ heard: 600 });
  assert.deepEqual((await r.h.give(DEV, { late: true, awayMs: 5000 })).body, { none: true, why: "there was newer listening than the phone's" });
  assert.deepEqual(r.asked, []);
  assert.equal(r.since, 5000, "since the phone was last away");
  assert.equal((await rig({ heard: 1 }).h.give(DEV, { late: true })).body.moved, true);
  assert.equal((await rig({ heard: 600 }).h.give(DEV)).body.moved, true, "the app saw the arrival: as before");
  const asleep = rig({ heard: 600, name: "Attic" });
  assert.equal((await asleep.h.give(DEV, { late: true })).body.none, true);
  assert.equal(asleep.h.pending.pinned(DEV), false, "nor does it wait for a PC that is asleep");
});

test("leaving again, or a second arrival, while the first is looked at: one answer moves the queue, or none", async () => {
  const away = rig({ during: (x, n) => { if (n === 1) x.h.left(DEV); } });
  assert.equal((await away.h.give(DEV, { late: true })).status, 503, "no answer about the queue: the app still owes it");
  assert.deepEqual(away.asked, []);
  const twice = rig();
  const both = await Promise.all([twice.h.give(DEV), twice.h.give(DEV)]);
  assert.equal(moves(twice).length, 1);
  assert.equal(both.filter((a) => a.body.moved).length, 1);
  const busy = rig();
  busy.h.pending.begin = () => false;   // as while a queue that waited is being moved (pending-home.js)
  assert.equal((await busy.h.give(DEV)).status, 503, "a queue on its way home is no answer about this one");
  assert.deepEqual(busy.asked, []);
});

/** A phone asleep in Roon's eyes, woken at the door: its player joins Roon when Rouen says hello for it. */
function asleep({ known = true, joins = true, ...o } = {}) {
  const r = rig(o), zone = r.zones.phone, hellos = [];
  delete r.zones.phone;
  const phone = known ? { device_id: DEV, name: "Phone", quality: "opus", online: false } : null;
  r.phones = phone ? [phone] : [];
  r.hello = (b) => { hellos.push(b); r.phones = [{ ...b, online: true }]; if (joins) queueMicrotask(() => { r.zones.phone = zone; }); return null; };
  return Object.assign(r, { hellos });
}
const JOIN = { name: "Phone", quality: "opus" };

test("woken at the door: Rouen joins Roon for a phone whose player isn't running, and its queue goes home", async () => {
  for (const known of [true, false]) {
    const r = asleep({ known });
    const first = await r.h.give(DEV, { late: true, join: JOIN });
    assert.equal(first.status, 503, "asked again once the phone is in Roon");
    assert.deepEqual(r.hellos, [{ device_id: DEV, ...JOIN }]);
    assert.deepEqual((await r.h.give(DEV, { late: true, join: JOIN })).body, { moved: true, name: "PC" });
    assert.equal(r.hellos.length, 1, "a phone in Roon is not joined again");
  }
});

test("a phone is joined only when it asks for it, and once", async () => {
  const r = asleep();
  assert.equal((await r.h.give(DEV, { late: true })).status, 503);
  assert.deepEqual(r.hellos, [], "an app that is open says its own hello");
  const off = asleep({ inn: false });
  assert.equal((await off.h.give(DEV, { join: JOIN })).body.none, true);
  assert.deepEqual(off.hellos, [], "nothing would move: Roon is not shown a phone for it");
  const live = rig();
  live.hello = () => assert.fail("a phone already there is left alone");
  assert.equal((await live.h.give(DEV, { join: JOIN })).body.moved, true);
  const slow = asleep({ joins: false });
  await slow.h.give(DEV, { join: JOIN });
  assert.equal((await slow.h.give(DEV, { join: JOIN })).status, 503);
  assert.equal(slow.hellos.length, 1, "still joining: not said twice");
});

test("woken at the door before any home zone is on: asked again later, and Roon isn't shown the phone for nothing", async () => {
  const r = asleep({ name: "" }), pc = r.zones.pc;
  delete r.zones.pc;
  const none = await r.h.give(DEV, { late: true, join: JOIN });
  assert.equal(none.status, 503, "the trip isn't over");
  assert.equal(none.body.later, true, "nor is it worth asking again in 5 seconds");
  assert.deepEqual(r.hellos, []);
  r.zones.pc = pc;
  await r.h.give(DEV, { late: true, join: JOIN });
  assert.equal((await r.h.give(DEV, { late: true, join: JOIN })).body.moved, true);
  const waits = asleep();
  delete waits.zones.pc;
  await waits.h.give(DEV, { join: JOIN });
  assert.equal((await waits.h.give(DEV, { join: JOIN })).body.pending, true, "a named home zone that is off: Rouen waits for it");
});

test("the app's late, away_ms and join reach the move; one that makes no sense is left out", async () => {
  const routes = {}, got = [];
  const on = (method) => (path, ...fns) => { routes[method + " " + path] = fns.at(-1); };
  const give = async (id, o) => { got.push([id, o]); return { status: 200, body: {} }; };
  mountHandover({ get: on("get"), post: on("post") }, { ...rig().h, give });
  const res = { status() { return res; }, json() { return res; } };
  for (const body of [{ late: true, away_ms: 5000 }, { late: 1, away_ms: -1 }, { away_ms: "5" }, { join: { name: " Phone ", quality: "opus", x: 1 } },
    { join: { name: "", quality: "opus" } }, { join: { name: "Phone", quality: "mp3" } }, { join: true }]) {
    await routes["post /api/phone/give"]({ body: { device_id: DEV, ...body } }, res);
  }
  const plain = { late: false, awayMs: undefined, join: undefined };
  assert.deepEqual(got.map((g) => g[1]), [{ late: true, awayMs: 5000, join: undefined }, plain, plain, { ...plain, join: JOIN }, plain, plain, plain]);
  assert.ok(got.every((g) => g[0] === DEV));
});

test("a fresh read of Roon's zones is put in the map only when it shows a queue", async () => {
  const told = [];
  const live = createZoneLive({ hooks: { changed: (z) => told.push(z.zone_id) } });
  const empty = { zone_id: "phone", display_name: "Rouen Phone", state: "stopped", queue_items_remaining: 0, outputs: [] };
  live.official("Subscribed", { zones: [empty, { zone_id: "pc", state: "playing", outputs: [] }] });
  let answer = [empty];
  const { refreshFrom } = require("../../lib/phone/kept-queue");
  const refresh = refreshFrom(() => ({ get_zones: (cb) => cb(false, { zones: answer }) }), live);
  await refresh("phone");
  assert.deepEqual(told, [], "empty still: nothing is said to have changed");
  answer = [{ ...empty, state: "paused", now_playing: np("Kept"), queue_items_remaining: 3 }, { zone_id: "pc", state: "stopped", outputs: [] }];
  await refresh("phone");
  assert.equal(live.map.phone.now_playing.three_line.line1, "Kept");
  assert.deepEqual(told, ["phone"]);
  assert.equal(live.map.pc.state, "playing", "no other zone is touched");
  answer = [{ ...answer[0], state: "playing", now_playing: np("Started") }];
  await refresh("phone");
  assert.equal(live.map.phone.now_playing.three_line.line1, "Kept", "one that plays is the feed's to say");
  await refreshFrom(() => null, live)("phone");
  await refreshFrom(() => ({ get_zones: (cb) => cb("NetworkError") }), live)("phone");
  await refreshFrom(() => ({ get_zones() { throw new Error("gone"); } }), live)("phone");
});

test("what was heard elsewhere since the phone was away: by the same listener, the song in hand with it", () => {
  const Database = require("../../lib/sqlite-compat").adapterOver(require("node:sqlite"));
  const db = new Database(":memory:");
  db.exec("CREATE TABLE plays (id INTEGER PRIMARY KEY, ts INTEGER, zone TEXT, track TEXT, artist TEXT, album TEXT, image_key TEXT, duration INTEGER, completed INTEGER)");
  const state = new Map();
  const l = createListening({ db: () => db, state, zoneName: (id) => ({ phone: "Rouen Phone", pc: "PC" })[id] || id,
    albums: () => [], version: () => 0, log() {}, debug() {} });
  l.migrate(db);
  const row = (ts, zone, heard, profile = "me") => db.prepare("INSERT INTO plays (ts, zone, heard, profile) VALUES (?,?,?,?)").run(ts, zone, heard, profile).lastInsertRowid;
  const since = 1_000_000;
  const row2 = (s, zone, heard, profile) => row(since + s * 1000, zone, heard, profile);
  const elsewhere = () => l.heardElsewhere("phone", since);
  assert.equal(elsewhere(), 0);
  row2(-900, "PC", 1500);
  row2(-9000, "Rouen Phone", 300);
  assert.equal(elsewhere(), 0, "the PC's before the trip, though later than the phone's last song: its queue was taken along");
  row2(300, "PC", 40);
  row2(310, "Kitchen", 500, "someone else");
  const id = row2(320, "PC", null);
  assert.equal(elsewhere(), 40);
  state.set("pc", { playId: id, elapsed: 25 });
  assert.equal(elsewhere(), 65);
  state.set("pc", { playId: 999, elapsed: 1500, heardAt: since - 1 });
  assert.equal(elsewhere(), 40, "a song left paused since before");
  state.set("pc", { playId: 999, elapsed: 1500, heardAt: since + 600_000 });
  assert.equal(elsewhere(), 640, "the same song, gone on with at home");
  state.set("phone", { playId: 998, elapsed: 900, heardAt: since + 600_000 });
  assert.equal(elsewhere(), 640, "its own is not elsewhere");
});

test("when a song was last heard is kept as it plays, not while it is paused", () => {
  const state = new Map();
  let now = 1000;
  const s = createScrobbler({ state, history: new Map(), historyEntry: () => null, pushHistory: () => [], store: () => null,
    match: () => null, libraryReady: () => false, runs: { noteTrack() {} }, changed() {}, now: () => now, log() {} });
  const say = (st, pos) => s.update({ zone_id: "pc", state: st, now_playing: { ...np("Song"), seek_position: pos, length: 300 } });
  say("playing", 0);
  now = 6000; say("playing", 5);
  assert.equal(state.get("pc").heardAt, 6000);
  now = 90000; say("paused", 5);
  assert.equal(state.get("pc").heardAt, 6000);
});
