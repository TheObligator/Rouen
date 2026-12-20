"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mountPhone } = require("../../lib/phone/routes");
const ID = "a".repeat(32);

test("ordered playback metadata follows the acknowledged cursor and can fall back independently", () => {
  const link_id = "c".repeat(32);
  const zone = { zone_id: "p", state: "playing", now_playing: { three_line: { line1: "First" }, queue_item_id: 11 } };
  const devices = { superseded: () => false, report: () => true, zoneFor: () => zone,
    commandsSince: () => undefined, playout: () => ({ available: 8000, bytes: 123 }) };
  let report;
  mountPhone({ get() {}, post(path, callback) { if (path === "/api/phone/state") report = callback; } },
    { devices, zones: () => ({ p: zone }), media: { settings: () => ({}) } });
  function read() {
    let result;
    report({ body: {
      device_id: ID, link_id, session: 1, state: "playing", position: 200, after: 4, events: true
    } }, { json(data) { result = data; } });
    return result;
  }
  const original = { ...process.env };
  try {
    const first = read();
    assert.equal(first.now.queue_item_id, "11");
    assert.equal(first.ack, 4);
    assert.equal(first.playout.bytes, 123);
    process.env.ROUEN_PHONE_EVENTS = "0";
    assert.equal((read()).now, undefined);
    assert.equal((read()).playout.bytes, 123);
    process.env.ROUEN_PHONE_EDGE = "0";
    assert.equal((read()).playout.bytes, undefined);
  } finally {
    for (const key of ["ROUEN_PHONE_EVENTS", "ROUEN_PHONE_EDGE"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
});
