"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEventHub } = require("../../lib/routes/events");

test("a second connection does not consume a pending revision or hide an idle change", async t => {
  let version = 1, connect;
  const hub = createEventHub({ revisions: () => ({ library: version }) });
  t.after(() => hub.close());
  hub.mount({ get(path, fn) { connect = fn; } });
  function listen() {
    const seen = [];
    connect({}, { set() {}, once() {}, end() {}, write(chunk) {
      if (chunk.includes("event: live")) seen.push(JSON.parse(chunk.split("data: ")[1]).rev.library);
    } });
    return seen;
  }
  const a = listen();
  version++;
  hub.pushZone("phone");
  const b = listen();
  await new Promise(resolve => { setTimeout(resolve, 120); });
  assert.deepEqual(a, [1, 2]);
  version++;
  await new Promise(resolve => { setTimeout(resolve, 1100); });
  assert.equal(a.at(-1), 3);
  assert.equal(b.at(-1), 3);
});
