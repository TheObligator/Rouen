"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { needsRecovery } = require("../../lib/tailscale/node");
const { createUpdater } = require("../../lib/updater");

test("the route advisory alone does not trigger a Tailscale restart", () => {
  const advisory = "Some peers are advertising routes but --accept-routes is false";
  const st = { state: "Running", online: true, health: [advisory] };
  assert.equal(needsRecovery(st), false);
  assert.equal(needsRecovery({ ...st, online: false }), true);
  assert.equal(needsRecovery({ ...st, health: [advisory, "DNS failure"] }), true);
  assert.equal(needsRecovery({ ...st, health: ["DNS failure"] }), true);
  assert.equal(needsRecovery({ ...st, state: "NeedsLogin", online: false }), false);
});

test("managed servers cannot install upstream code in place", async () => {
  process.env.ROUEN_IMAGE_MANAGED = "1";
  const updater = createUpdater({ dir: __dirname, currentVersion: "1.0.0", viaLauncher: true });
  assert.equal((await updater.checkNow()).checkedAt, 0);
  assert.match((await updater.apply()).apply.error, /Docker host/);
});
