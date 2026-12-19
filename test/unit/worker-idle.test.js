"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createZoneLive } = require("../../lib/zone-live");

test("maintenance waits for a minute of uninterrupted idle across all subscribed zones", () => {
  let now = 0;
  const feed = createZoneLive({ now: () => now });
  const zone = state => ({ zone_id: "a", state });
  const change = state => feed.official("Changed", { zones_changed: [zone(state)] });
  const snapshot = () => feed.official("Subscribed", { zones: [zone("paused"), { zone_id: "b", state: "stopped" }] });
  assert.equal(feed.idleMs(), null);
  snapshot();
  now += 60000;
  assert.equal(feed.idleMs(), 60000);
  for (const state of ["playing", "loading", "buffering", undefined]) {
    change(state);
    now += 80000;
    assert.equal(feed.idleMs(), 0);
    change("paused");
    now += 1000;
    assert.equal(feed.idleMs(), 1000);
  }
  feed.official("Changed", { zones_added: [{ zone_id: "c", state: "playing" }] });
  assert.equal(feed.idleMs(), 0);
  feed.official("Changed", { zones_removed: ["c"] });
  now += 65000;
  assert.equal(feed.idleMs(), 65000);
  snapshot();
  assert.equal(feed.idleMs(), 0);
  feed.officialGone();
  assert.equal(feed.idleMs(), null);
  feed.official("Subscribed", {});
  assert.equal(feed.idleMs(), null);
});

test("worker activity, missing data and pending streams veto a quiet Core", () => {
  const { maintenanceState } = require("../../lib/playback/maintenance");
  const status = (phones, ms = 60000) => maintenanceState(ms, phones, { enabled: false });
  const phone = state => ({ online: true, player: { pending: null, session: null, device: { state } } });
  assert.equal(status([]).idle, true);
  assert.equal(status([phone("paused")]).idle, true);
  assert.equal(status([{ online: false }]).idle, true);
  assert.equal(status([], 59999).idle, false);
  assert.equal(status([], null).idle, false);
  for (const value of [null, {}, [phone("playing")], [phone("buffering")], [{}], [{ online: true }]])
    assert.equal(status(value).idle, false);
  const paused = phone("paused");
  paused.player.pending = 2;
  assert.equal(status([paused]).idle, false);
  paused.player.pending = null;
  paused.player.session = 4;
  assert.equal(status([paused]).idle, false);
  const ts = { enabled: true, online: true, serving: true };
  assert.equal(maintenanceState(60000, [], ts).ready, true);
  assert.equal(maintenanceState(60000, [], { ...ts, serving: false }).ready, false);
});

test("private maintenance socket checks live worker state and returns only the decision", async t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const http = require("node:http");
  const { once } = require("node:events");
  const { listenMaintenance } = require("../../lib/playback/maintenance");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "idle-"));
  let quiet = 70000, fail = false;
  const server = listenMaintenance(dir, () => quiet, async () => {
    if (fail) throw new Error("unavailable");
    return { phones: [{ online: false, name: "private" }], status: { enabled: false } };
  });
  await once(server, "listening");
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const query = () => new Promise((resolve, reject) => {
    http.get({ socketPath: path.join(dir, "maintenance.sock"), path: "/idle" }, res => {
      let text = "";
      res.on("data", b => { text += b; });
      res.on("end", () => resolve([res.statusCode, text && JSON.parse(text)]));
    }).on("error", reject);
  });
  assert.deepEqual(await query(), [200, { ready: true, idle: true }]);
  quiet = 0;
  assert.deepEqual(await query(), [200, { ready: true, idle: false }]);
  fail = true;
  assert.deepEqual(await query(), [503, ""]);
});
