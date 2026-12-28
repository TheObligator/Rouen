"use strict";
// Nothing sends Roon a Play, Pause, skip or seek around the owner of the phones' commands (lib/phone/commands.js,
// 2.1.1-t84). index.js can't be started here, so its wiring is read; what the owner does is phone-commands.test.js's.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { REPO_ROOT } = require("../lib/extract");
const { AUTOMATIC } = require("../../lib/phone/commands");

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
const modules = (dir) => fs.readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? modules(dir + "/" + e.name) : e.name.endsWith(".js") ? [dir + "/" + e.name] : []);
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");
const index = code(read("index.js"));

test("index.js puts the owner in front of the one native-first transport, for every zone with a phone in it", () => {
  assert.equal([...index.matchAll(/createNativeFirst\(/g)].length, 1);
  assert.match(index, /const nativeFirst = createPhoneCommands\(createNativeFirst\(\{[^\n]*\}\),\n {2}\{ zones: \(\) => zones, isPhone: z => phoneDevices\(\)\.containsPhone\(z\), paused: id => continueListening\(\)\.cancel\(id\) \}\);/);
  assert.match(index, /mountTransport\(app, \{[^\n]*transport: nativeFirst \}\)/);
  assert.match(index, /control: \(zoneId, op, done, why, fix\) => nativeFirst\.control\(zoneId, op, \(err\) => done\(err \|\| null\), why, fix\),/);
  assert.match(index, /media: \{ transport: nativeFirst,/);
  assert.match(read("lib/tailscale/mount.js"), /o\.control\(id,op,done,"phone",fix\);/);
});

test("the owner is told what Roon shows, of a new queue, and of Pause all", () => {
  assert.equal([...index.matchAll(/transportFirst\(\)\.observe\(z\);/g)].length, 2, "a zone added and a zone changed");
  assert.match(index, /queued:id => transportFirst\(\)\.newQueue\(id\)/);
  assert.match(index, /play_from_here: \(id, \.\.\.a\) => \{ transportFirst\(\)\.newQueue\(id\);/, "a skipped album");
  assert.match(index, /pausingAll:\(\) => transportFirst\(\)\.pausingAll\(\)/);
});

test("no module sends a control or a seek to Roon's own transport service itself", () => {
  const senders = ["index.js", ...modules("lib")].filter((f) => /RoonApiTransport\s*\.\s*(control|seek|pause_all)\b/.test(code(read(f))));
  assert.deepEqual(senders, []);
  // Another name for the service would hide a command from the line above: who may name it, and for what.
  const uses = {};
  for (const f of modules("lib")) for (const m of code(read(f)).matchAll(/RoonApiTransport(?:\s*\.\s*(\w+))?/g)) (uses[f] ||= new Set()).add(m[1]);
  assert.deepEqual(Object.fromEntries(Object.entries(uses).map(([f, s]) => [f, [...s]])), {
    "lib/queue-peek.js": ["subscribe_queue"], "lib/roon-direct/official-queue.js": ["subscribe_queue"],
    "lib/routes/queue.js": ["subscribe_queue"], "lib/routes/play-from-here.js": ["play_from_here"] });
  // Given the whole service, a module could: only the transports that stand in front of it are, and what only reads.
  assert.deepEqual([...index.matchAll(/=> \(?core \? core\.services\.RoonApiTransport : null\)?/g)].length, 2, "native-first and devices-first");
  assert.ok(!/=> core\.services\.RoonApiTransport,/.test(index));
});

test("every automatic command says it is one, so it never takes over from a person's", () => {
  const all = ["index.js", ...modules("lib")].filter((f) => f !== "lib/phone/commands.js").map((f) => code(read(f))).join("\n");
  for (const why of AUTOMATIC) assert.match(all, new RegExp('[,)}] "' + why + '"\\)'), why);
  assert.equal([...code(read("lib/phone/stall.js")).matchAll(/done, "stall"\)/g)].length, 2, "its seek and its pause");
});
