"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { connectPlayer } = require("../../lib/playback/client");
const { emptyStart } = require("../../lib/phone/stall");

test("only a single completed segment with no PCM is empty", () => {
  const empty = { done: true, length: 0 };
  assert.equal(emptyStart([empty]), true);
  assert.equal(emptyStart([{ done: true, length: 3590 }], { failed: false, bytes: 0 }), true);
  const open = [{ done: false, length: 0 }];
  assert.equal(emptyStart(open, { failed: true, bytes: 0 }), true);
  assert.equal(emptyStart(open, { failed: false, bytes: 0 }), false);
  assert.equal(emptyStart([{ done: false, length: 23 }], { failed: true, bytes: 0 }), true);
  assert.equal(emptyStart(open, { failed: true, bytes: 1 }), false);
  for (const rows of [undefined, [], [{ done: false, length: 0 }], [{ done: true, length: 1 }], [empty, empty]])
    assert.equal(emptyStart(rows), false);
});

for (const mode of ["legacy", "current", "header"]) test("empty car resume over " + mode + " worker IPC", async t => {
  const pinned = mode === "legacy";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dry-"));
  const id = "a".repeat(32);
  const device = { device_id: id, zone: "Rouen Test", online: true };
  const player = { session: 7, pending: null, device: { state: "buffering", position: 0 }, timeline: [{ done: true, length: 0 }] };
  let snapshots = 0, current = true;
  const worker = http.createServer((req, res) => {
    req.resume();
    const send = data => res.end(JSON.stringify(data));
    if (req.url === "/registry") return send({ devices: [device], tailscale: { enabled: false } });
    if (req.url === "/api/debug/phones") {
      snapshots++;
      return send({ phones: [{ ...device, player }] });
    }
    assert.equal(req.url, "/api/phone/state");
    if (current) res.setHeader("x-rouen-current", "1");
    if (mode === "header") {
      res.setHeader("x-rouen-empty", "0");
      return send({ ok: true, playout: { headerStalled: true } });
    }
    if (!pinned) res.setHeader("x-rouen-empty", "1");
    send({ ok: true });
  });
  worker.listen(path.join(dir, "player.sock"));
  await once(worker, "listening");
  let state;
  const app = { all() {}, get() {}, post(route, fn) { if (route === "/api/phone/state") state = fn; } };
  const actions = [];
  const zone = { display_name: device.zone, zone_id: "phone", state: "playing", is_seek_allowed: true,
    now_playing: { queue_item_id: 123, three_line: { line1: "Song" }, length: 700, seek_position: 306.119 } };
  if (mode === "header") {
    zone.outputs = [{ output_id: "speaker" }];
    require("../../lib/zone-resume").changed({ ...zone, state: "paused" }, zone, Date.now() - 3000);
    zone.now_playing.seek_position = 0;
  }
  const client = connectPlayer(app, dir, { host: () => "", zones: () => ({ phone: zone }),
    media: { settings: () => ({}), transport: { seek: (...args) => actions.push(args.slice(0, 3)) } },
    control: (...args) => actions.push(args.slice(0, 2)) }, false);
  t.after(() => {
    client.close();
    worker.closeAllConnections();
    worker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await client.tailscale.start();
  async function report() {
    let result;
    await state({ method: "POST", body: { device_id: id, session: 7, state: "buffering", position: 0, buffered: 0 } },
      { set() { return this; }, status(code) { assert.equal(code, 200); return this; }, json(data) { result = data; } });
    if (mode === "header") {
      assert.equal(result.playout.headerStalled, true);
      delete result.playout;
    }
    return result;
  }
  current = false;
  assert.deepEqual(await report(), { ok: true });
  current = true;
  assert.deepEqual(await report(), { ok: true });
  assert.equal(snapshots, 0);
  await require("node:timers/promises").setTimeout(550);
  if (pinned) {
    player.session = 8;
    assert.deepEqual(await report(), { ok: true }, "discard a stale worker snapshot");
    player.session = 7;
    await require("node:timers/promises").setTimeout(550);
  }
  assert.deepEqual(await report(), { ok: true, recovering: true });
  assert.deepEqual(await report(), { ok: true });
  assert.deepEqual(actions, [["phone", "absolute", 305]]);
  if (!pinned) assert.equal(snapshots, 0);
});

test("only an audible cache with zero live progress enables the shorter header timeout", () => {
  const handlers = {};
  let reported, clock;
  const devices = {
    superseded: () => false,
    report(id, state) { reported = state; return true; },
    playout(id, session, cached) { clock = cached; },
  };
  require("../../lib/phone/routes").mountPhone({ get() {}, post(path, fn) { handlers[path] = fn; } },
    { devices, onReport() {} });
  for (const patch of [{}, { cachedAudio: false }, { cachedAudio: "true" }, { state: "playing" },
    { position: 10 }, { buffered: 100 }, { cachedAudio: undefined }]) {
    const body = { device_id: "a".repeat(32), session: 1, position: 0, buffered: 0,
      state: "buffering", cachedAudio: true, ...patch };
    handlers["/api/phone/state"]({ body }, { json() {} });
    assert.equal(reported.cachedAudio === true, !Object.keys(patch).length);
    assert.equal(clock, reported.cachedAudio === true);
  }
});
