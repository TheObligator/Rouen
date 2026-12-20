"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createDevices } = require("../../lib/phone/devices");
const { startup } = require("../../lib/phone/start");
const { mountPhone } = require("../../lib/phone/routes");

const device_id = "a".repeat(32), link_id = "b".repeat(32);

function fixture() {
  const devices = createDevices({ host: () => "", makePlayer: () => assert.fail("unexpected player") });
  const mirror = link => devices.mirror([{ device_id, link, zone: "Rouen Pixel", online: true }]);
  mirror(link_id);
  const song = { length: 200, seek_position: 199, image_key: "same", three_line: { line1: "First", line2: "Band", line3: "Record" } };
  const z = { zone_id: "z", display_name: "Rouen Pixel", state: "playing", now_playing: song };
  const events = startup({});
  let now, reads = 0;
  const app = { get(url, handler) { if (url === "/api/phone/now") now = handler; }, post() {} };
  mountPhone(app, { devices, zones: () => { reads++; return { z }; },
    media: { settings: () => ({ shuffle: false, loop: "disabled" }) } });
  function request(query) {
    const req = { method: "GET", path: "/api/phone/now", query: { device_id, link_id, ...query } };
    const res = Object.assign(new EventEmitter(), { locals: {}, replies: [], code: 200,
      set() {}, status(code) { this.code = code; return this; }, json(body) { this.replies.push(body); } });
    events.middleware(req, res, () => now(req, res));
    return res;
  }
  return { request, changed: events.changed, mirror, song, z, reads: () => reads };
}

test("same album change just after the end check wakes the phone without another five second poll", () => {
  const { request, changed, song } = fixture();
  const first = request({}).replies[0];
  const held = request({ watch: "1", after: first.controls.track });
  assert.equal(held.replies.length, 0);
  song.seek_position = 0;
  changed();
  assert.equal(held.replies.length, 0, "an old title with a reset clock is not a new song");
  song.three_line.line1 = "Second";
  changed();
  changed();
  assert.equal(held.replies.length, 1);
  assert.equal(held.replies[0].title, "Second");
  assert.equal(held.replies[0].image_key, first.image_key);
  assert.notEqual(held.replies[0].controls.track, first.controls.track);
  assert.equal(request({ watch: "1", after: first.controls.track }).replies[0].title, "Second");
});

test("watch opt-in, heartbeat, disconnect and replacement keep the poll bounded", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { request, changed, reads, mirror, song } = fixture();
  assert.equal(request({}).replies[0].watch, undefined);
  const sample = request({ watch: "1" }).replies[0];
  assert.equal(sample.watch, true);
  const follow = () => request({ watch: "1", after: sample.controls.track });
  const held = follow();
  song.seek_position = 200;
  t.mock.timers.tick(5000);
  assert.equal(held.replies[0].seek, 200);
  const closed = follow();
  closed.emit("close");
  const before = reads();
  changed();
  t.mock.timers.tick(5000);
  assert.equal(reads(), before);
  assert.deepEqual(closed.replies, []);
  const retired = follow();
  mirror("d".repeat(32));
  changed();
  assert.equal(retired.code, 410);
  assert.equal(retired.replies[0].title, undefined);
});

test("skip outcomes survive a lost response, with concurrent duplicates and no blind replay", () => {
  const devices = createDevices({ host: () => "", makePlayer: () => assert.fail() });
  devices.mirror([{ device_id, link: link_id, zone: "Rouen Pixel", online: true }]);
  const z = { zone_id: "z", display_name: "Rouen Pixel", state: "playing" };
  let handler, finish, count = 0;
  mountPhone({ get() {}, post(p, fn) { if (p === "/api/phone/control") handler = fn; } },
    { devices, zones: () => ({ z }), control(id, op, cb) { count++; finish = cb; } });
  function post(op) {
    const res = { code: 200, status(n) { this.code = n; return this; }, json(body) { this.body = body; } };
    handler({ body: { device_id, link_id, op, operation: "abcdefab-1234-4100-8200-0123456789ab" } }, res);
    return res.body;
  }
  post("next");
  assert.equal(post("next").outcome, "pending");
  assert.equal(post("outcome").outcome, "pending");
  finish(null);
  assert.equal(post("outcome").outcome, "accepted");
  assert.equal(post("next").outcome, "accepted");
  assert.equal(count, 1);
});
