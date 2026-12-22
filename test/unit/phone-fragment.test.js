"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { candidate, seek, arm, repairFor } = require("../../lib/phone/fragment");

test("a recovery seek stays on the original playing song and requires a buffered opening", () => {
  const zone = { state: "playing", zone_id: "phone", is_seek_allowed: true,
    now_playing: { queue_item_id: 12, length: 116, seek_position: 0 } };
  const media = { settings: () => ({}), transport: { seek: () => assert.fail("unexpected seek") } };
  const report = { state: "playing", position: 0, buffered: 7000 };
  const track = candidate(zone, media, report);
  assert.ok(track);
  for (const patch of [{ state: "paused" }, { state: "buffering" }, { position: 3000 }, { buffered: 0 }])
    assert.equal(candidate(zone, media, { ...report, ...patch }), null);
  zone.now_playing.queue_item_id++;
  assert.equal(seek(zone, media, report, track, 7, () => {}), false);
  zone.now_playing.seek_position = 45;
  assert.equal(candidate(zone, media, report), null);
});

test("a continuation is limited to one short window on the current session", () => {
  const current = { n: 3, meta: [{ truncated: true }], segmentOk: () => true, timeline: () => [{ length: 3590 }] };
  const s = { current, device: { session: 3, state: "playing", at: 0, position: 100 } };
  assert.equal(arm(s, 2, 0), null);
  assert.equal(arm({ ...s, pending: {} }, 3, 0), null);
  assert.equal(arm(s, 3, 3000), null);
  assert.equal(arm(s, 3, 0), 3);
  assert.equal(arm(s, 3, 1), null);
  assert.equal(repairFor(current, 100).trim, 590);
  assert.equal(repairFor(current, 1200), null);
});

test("the app requires a current worker and rechecks the song after reserving a continuation", async t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "fragment-"));
  const id = "a".repeat(32);
  const zone = { display_name: "Rouen Test", zone_id: "phone", state: "playing", is_seek_allowed: true,
    now_playing: { queue_item_id: 1, length: 116, seek_position: 0, three_line: { line1: "Song" } } };
  let current = false, change = false, reservations = 0;
  const worker = require("node:http").createServer((req, res) => {
    req.resume();
    const send = data => res.end(JSON.stringify(data));
    if (req.url === "/registry") return send({ tailscale: { enabled: false }, devices: [{ device_id: id, zone: zone.display_name, online: true }] });
    if (req.url === "/continuation") {
      reservations++;
      if (change) zone.now_playing.queue_item_id++;
      return send({ target: 7 });
    }
    if (current) res.setHeader("x-rouen-current", "1");
    send({ ok: true, playout: { truncated: true, available: 7550 } });
  }).listen(path.join(dir, "player.sock"));
  await require("node:events").once(worker, "listening");
  const app = { all() {}, get() {}, post(route, fn) { this[route] = fn; } };
  const actions = [];
  const client = require("../../lib/playback/client").connectPlayer(app, dir, { host: () => "", zones: () => ({ phone: zone }),
    media: { settings: () => ({}), transport: { seek: (...args) => actions.push(args.slice(0, 3)) } } }, false);
  t.after(() => { client.close(); worker.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await client.tailscale.start();
  async function send() {
    const body = { device_id: id, session: 5, position: 100, buffered: 7200, state: "playing" };
    await app["/api/phone/state"]({ method: "POST", body },
      { set() { return this; }, status(code) { assert.equal(code, 200); return this; }, json() {} });
  }
  await send();
  assert.equal(reservations, 0);
  current = change = true;
  await send();
  assert.equal(reservations, 1);
  assert.deepEqual(actions, []);
  change = false;
  await send();
  assert.deepEqual(actions, [["phone", "absolute", 7]]);
});
