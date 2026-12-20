"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { nextBoundary } = require("../../lib/phone/next-cache");

test("next-song cache waits for a completed, buffered segment of this phone session", () => {
  const report = { session: 3, position: 187000, buffered: 239000, state: "playing" };
  const first = { start: 0, length: 200021.3, done: true, ok: true };
  const second = { start: 200021.3, length: 45000, done: false };
  const phone = { session: 3, timeline: [first, second] };
  assert.deepEqual(nextBoundary(phone, report), { session: 3, start: 200021, boundary: 200021 });
  for (const delta of [{session:4}, {state:"paused"}, {buffered:196000}, {position:0}, {position:201000}])
    assert.equal(nextBoundary(phone, {...report, ...delta}), null);
  for (const delta of [{done:false}, {ok:false}, {length:0}])
    assert.equal(nextBoundary({...phone, timeline:[{...first,...delta},second]},report),null);
  assert.equal(nextBoundary({...phone, timeline:[first]}, report), null);
  assert.deepEqual(nextBoundary({session:3, timeline:[first],pending:4},report),
    { session: 4, start: 0, boundary: 200021 });
});

test("t29 private timeline omits ok but must still show completed audio and a successor", () => {
  const report = { session: 24, state: "playing", position: 386000, buffered: 498000 };
  const first = { index: 0, start: 0, length: 396451.5, done: true };
  const next = { index: 1, start: 396451.5, length: 180000, done: true };
  const phone = { session: 24, timeline: [first, next] };
  assert.equal(nextBoundary(phone, report), null);
  assert.deepEqual(nextBoundary(phone, report, true), { session: 24, start: 396452, boundary: 396452 });
  for (const timeline of [[first], [{ ...first, ok: false }, next], [first, { ...next, ok: false }],
    [first, { ...next, start: 397000 }], [{ ...first, done: false }, next]])
    assert.equal(nextBoundary({ ...phone, timeline }, report, true), null);
  assert.deepEqual(nextBoundary({ ...phone, timeline: [first], pending: 25 }, report, true),
    { session: 25, start: 0, boundary: 396452 });
});

test("the app can read a pinned worker's boundary over its socket only for an explicit request", async t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { once } = require("node:events");
  const { connectPlayer } = require("../../lib/playback/client");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "next-"));
  const id = "a".repeat(32);
  const player = { session: 5, pending: 6, timeline: [{ start: 0, length: 15000, done: true }] };
  let probes = 0;
  const server = require("node:http").createServer((req, res) => {
    req.resume();
    if (req.url === "/api/debug/phones") {
      probes++;
      res.end(JSON.stringify({ phones: [{ device_id: id, online: true, player }] }));
    } else res.end(JSON.stringify({ ok: true }));
  }).listen(path.join(dir, "player.sock"));
  await once(server, "listening");
  const app = { all() {}, get() {}, post(route, fn) { this[route] = fn; } };
  const client = connectPlayer(app, dir, { host: () => "" }, false);
  t.after(() => {
    client.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function send(cache_next) {
    let result;
    const body = { device_id: id, session: 5, position: 12000, buffered: 15000, state: "playing", cache_next };
    await app["/api/phone/state"]({ method: "POST", headers: {}, body },
      { set() { return this; }, status() { return this; }, json(data) { result = data; } });
    return result;
  }
  assert.deepEqual(await send(false), { ok: true });
  assert.equal(probes, 0);
  assert.deepEqual(await send(true), { ok: true, next_audio: { session: 6, start: 0, boundary: 15000 } });
  assert.equal(probes, 1);
});

test("a decoder boundary can be announced before the entire song is cached", () => {
  const phone = { session: 3, timeline: [{ start: 0, length: 20000, done: true, ok: true }, { start: 20000, length: 3500 }] };
  const report = { session: 3, position: 8000, buffered: 9500, state: "playing", timing: true };
  assert.deepEqual(nextBoundary(phone, report), { session: 3, start: 20000, boundary: 20000, timingOnly: true });
  assert.equal(nextBoundary(phone, { ...report, timing: false }), null);
});
