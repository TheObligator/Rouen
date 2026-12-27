"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createZoneLive } = require("../../lib/zone-live");
const { createDevices } = require("../../lib/phone/devices");
const { mountPhone, phoneNow } = require("../../lib/phone/routes");
const { createContinue } = require("../../lib/continue-listening");
const { startup } = require("../../lib/phone/start");

const id = "a".repeat(32), link = "b".repeat(32);
const song = { three_line: { line1: "The City", line2: "The 1975", line3: "Deluxe" },
  length: 222, queue_item_id: 42 };
function fixture(t) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const zones = createZoneLive({});
  const devices = createDevices({ host: () => "", makePlayer: () => assert.fail() });
  function mirror(owner = link) {
    devices.mirror([{ device_id: id, link: owner, online: true, zone: "Rouen Pixel" }]);
  }
  mirror();
  function zone(state, seek_position, fields = {}) {
    const z = { zone_id: "p", state, display_name: "Rouen Pixel", is_seek_allowed: true, queue_items_remaining: 22,
      outputs: [{ output_id: "pixel" }], now_playing: { ...song, seek_position, ...fields } };
    if (zones.map.p) zones.official("Changed", { zones_changed: [z] });
    else zones.official("Subscribed", { zones: [z] });
    return z;
  }
  zone("paused", 8);
  zone("playing", 8);
  function report(position, state = "playing", extra = {}, clock = {}) {
    devices.observePlayout(id, { position, buffered: 496380, session: 8, state, link_id: link, ...extra },
      { end: 499000, early: false, ...clock }, zones.map);
  }
  const actions = [], handlers = {};
  const media = { settings: () => ({}), transport: { seek: (z, mode, seconds, done) => {
    actions.push([z, mode, seconds]);
    handlers.finish = done;
  } } };
  mountPhone({ get() {}, post(path, fn) { handlers[path] = fn; } }, {
    devices, zones: () => zones.map, media,
    control(z, op, done) { actions.push([z, op]); done(null); },
  });
  function control(op) {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    handlers["/api/phone/control"]({ body: { device_id: id, link_id: link, op } }, res);
    return res;
  }
  function pause() {
    report(0);
    t.mock.timers.tick(110000);
    zone("playing", 123);
    report(110322);
    const z = zone("paused", 123);
    t.mock.timers.tick(46);
    report(111157, "paused");
    return z;
  }
  return { zone, zones, report, pause, actions, handlers, control, mirror, devices };
}

test("a resume eight seconds into a track pauses at 119.157 even when Roon saved 123 first", t => {
  const f = fixture(t);
  const z = f.pause();
  assert.equal(phoneNow(z).seek, 119.157);
  assert.equal(z.now_playing.seek_position, 123, "preserve the raw Roon feed");
  t.mock.timers.tick(60000);
  assert.equal(phoneNow(z).seek, 119.157);
  const saved = createContinue({ zones: () => f.zones.map, owner: () => "me", pending: () => false,
    queue: async () => [], radio: new Set(), allowed: () => true, isPhone: () => true });
  saved.observe(z);
  saved.gone(z);
  delete f.zones.map.p;
  assert.equal(saved.preview("me", "p"), null);
  f.zone("stopped", 0).now_playing = null;
  f.zones.map.p.queue_items_remaining = 0;
  assert.equal(saved.preview("me", "p").now_playing.seek_position, 119);
});

test("fast resume validates the audible point, then only explicit Play reconciles a cold stream once", t => {
  const f = fixture(t);
  const z = f.pause();
  t.mock.timers.tick(7000);
  const events = startup({ lookup: () => z, current: () => true, preview: () => null });
  const req = { method: "POST", path: "/api/phone/resume-play", body: {
    device_id: id, link_id: link, title: "The City", artist: "The 1975", album: "Deluxe", image: "", position: 119157,
  } };
  const res = { status() { return this; }, json(body) { this.body = body; } };
  events.middleware(req, res, () => f.handlers[req.url](req, res));
  assert.deepEqual(f.actions, [["p", "absolute", 119]]);
  f.zone("paused", 119);
  f.handlers.finish(null);
  assert.deepEqual(f.actions, [["p", "absolute", 119], ["p", "play"]]);
  assert.deepEqual(res.body, { ok: true });
});

test("a replacement owner, command, seek or queue change during correction cancels delayed Play", t => {
  for (const reason of ["owner", "command", "queue", "seek"]) {
    const f = fixture(t);
    f.pause();
    t.mock.timers.tick(7000);
    f.control("play");
    if (reason === "owner") f.mirror("c".repeat(32));
    if (reason === "command") f.control("pause");
    if (reason === "queue") f.zone("paused", 123, { queue_item_id: 43 });
    if (reason === "seek") f.zone("paused", 45);
    f.handlers.finish(null);
    assert.ok(!f.actions.some(a => a[1] === "play"), reason);
  }
});

test("warm resume, manual repositioning and a different stream leave Play alone", t => {
  for (const reason of ["warm", "seek", "session", "tail", "link"]) {
    const f = fixture(t);
    const z = f.pause();
    if (reason === "seek") z.now_playing.seek_position = 121;
    if (reason === "session") f.report(0, "playing", { session: 9 });
    if (reason === "tail") f.report(111158, "playing", {}, { early: true });
    if (reason === "link") f.mirror("c".repeat(32));
    if (reason !== "warm") {
      t.mock.timers.tick(7000);
      assert.equal(phoneNow(z).seek, z.now_playing.seek_position, reason);
    }
    if (reason === "link") continue;
    f.control("play");
    assert.deepEqual(f.actions, [["p", "play"]], reason);
  }
});

test("the song clock advances only through confirmed reserve and expires on silence", t => {
  const f = fixture(t);
  f.report(0, "playing", { buffered: 2500 });
  t.mock.timers.tick(5000);
  assert.equal(phoneNow(f.zones.map.p).seek, 10.5);
  t.mock.timers.tick(1001);
  assert.equal(phoneNow(f.zones.map.p).seek, 8);
});

test("diagnostics separate session, song and Roon time only for the matching worker sample", t => {
  const f = fixture(t);
  f.pause();
  const player = { device: { position: 111157, session: 8 } };
  const older = { device: { position: 111157, session: 7 } };
  const phones = [player, older].map(p => ({ device_id: id, online: true, player: p }));
  require("../../lib/phone/song-clock").annotate(phones, f.devices, f.zones.map);
  assert.deepEqual(player.song_clock, { session: 8, position_ms: 119157, origin_ms: 8000, roon_ms: 123000 });
  assert.equal(player.device.position, 111157);
  assert.equal(older.song_clock, undefined);
});

test("an unconfirmed start or an unrelated phone cannot move the pause time", t => {
  for (const event of ["late", "seek", "wrong owner", "too far", "early"]) {
    const f = fixture(t);
    if (event === "late") t.mock.timers.tick(7000);
    if (event === "seek") f.zone("playing", 45);
    f.report(event === "too far" ? 5000 : 0, "playing",
      event === "wrong owner" ? { link_id: "other" } : {}, { early: event === "early" });
    t.mock.timers.tick(110000);
    f.zone("playing", 123);
    f.report(111157, "paused");
    const z = f.zone("paused", 123);
    assert.equal(phoneNow(z).seek, 123, event);
  }
});

test("the final phone report can land while the native zone still shows playing", t => {
  const f = fixture(t);
  f.report(0);
  t.mock.timers.tick(110000);
  f.zone("playing", 123);
  f.report(110322);
  const paused = f.zone("paused", 123);
  const merged = { ...paused, state: "playing" };
  require("../../lib/zone-resume").link(paused, merged);
  f.zones.map.p = merged;
  f.report(111157, "paused");
  assert.equal(phoneNow(paused).seek, 119.157);
});

test("a long stationary pause requests the saved position before Play even without a phone clock", t => {
  const f = fixture(t);
  f.zone("paused", 101);
  t.mock.timers.tick(29999);
  f.control("play");
  assert.deepEqual(f.actions, [["p", "play"]]);
  f.zone("paused", 101);
  t.mock.timers.tick(1);
  f.control("play");
  f.control("play");
  assert.deepEqual(f.actions, [["p", "play"], ["p", "absolute", 101]]);
  f.handlers.finish(null);
  assert.deepEqual(f.actions.at(-1), ["p", "play"]);
});

test("a cold seek never overrides a new pause, queue change or manual seek", t => {
  for (const action of ["pause", "queue", "seek", "playing", "refused"]) {
    const f = fixture(t);
    f.zone("paused", 101);
    t.mock.timers.tick(31000);
    f.control("play");
    if (action === "pause") f.control("pause");
    if (action === "queue") f.zone("paused", 101, { queue_item_id: 43 });
    if (action === "seek") f.zone("paused", 50);
    if (action === "playing") f.zone("playing", 101);
    f.handlers.finish(action === "refused" ? "unsupported" : null);
    assert.equal(f.actions.some(a => a[1] === "play"), action === "refused", action);
  }
});

test("changed positions, unseekable tracks and song boundaries keep ordinary Play", t => {
  for (const reason of ["moved", "unseekable", "start", "end", "changed"]) {
    const f = fixture(t);
    const z = f.zone("paused", reason === "start" ? 0 : reason === "end" ? 221 : 101);
    t.mock.timers.tick(60000);
    if (reason === "moved") f.zone("paused", 118);
    if (reason === "changed") f.zone("paused", 101, { queue_item_id: 43 });
    if (reason === "unseekable") z.is_seek_allowed = false;
    f.control("play");
    assert.deepEqual(f.actions, [["p", "play"]], reason);
  }
});

test("an unanswered resume seek permits one Play only while the same pause still owns it", t => {
  for (const action of ["idle", "pause", "next", "queue", "replaced"]) {
    const f = fixture(t);
    f.zone("paused", 101);
    t.mock.timers.tick(31000);
    const reply = f.control("play");
    if (action === "pause" || action === "next") f.control(action);
    if (action === "queue") f.zone("paused", 101, { queue_item_id: 43 });
    if (action === "replaced") f.mirror("c".repeat(32));
    t.mock.timers.tick(1500);
    assert.equal(f.actions.filter(a => a[1] === "play").length, action === "idle" ? 1 : 0, action);
    assert.equal(reply.code || 200, action === "idle" ? 200 : 410);
    const answer = reply.body;
    f.handlers.finish(null);
    assert.equal(reply.body, answer);
    assert.equal(f.actions.filter(a => a[1] === "play").length, action === "idle" ? 1 : 0);
  }
});
