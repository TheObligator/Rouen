"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mountSharedLog } = require("../../lib/phone/shared-log");
const { needsLogin } = require("../../lib/login-routes");

test("shared playback log has one private, expiring copy and no read endpoint", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rouen-log-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "latest.txt");
  let send;
  const app = { post(url, fn) {
    assert.equal(url, "/api/phone/shared-log");
    assert.ok(needsLogin("POST", url));
    send = fn;
  } };
  mountSharedLog(app, root);
  async function post(report) {
    let result;
    await send({ body: { report, name: "../wrong" } },
      { sendStatus(code) { result = code; }, json(data) { result = data; } });
    return result;
  }
  assert.equal(await post(""), 400);
  assert.equal(await post("x".repeat(300000)), 413);
  assert.match((await post("first report")).receipt, /^[0-9A-F]{8}$/);
  assert.match((await post("new report")).receipt, /^[0-9A-F]{8}$/);
  assert.deepEqual(fs.readdirSync(root), ["latest.txt"]);
  assert.ok(fs.readFileSync(file, "utf8").endsWith("new report"));
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /first report/);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.utimesSync(file, new Date(0), new Date(0));
  mountSharedLog(app, root);
  assert.equal(fs.existsSync(file), false);
});
