"use strict";
// ---------------------------------------------------------------------------
// Random Album Radio stays on until YOU switch it off (2.1.1-t86, dev/design/queue-transfer.md §3).
//
// On the owner's server the switch went off 21 times in 19 days and nobody had touched it: it went with the queue at
// every transfer, and the zone left behind stayed off. Run through index.js's own handleRadioZone with the real switch,
// gate and transfer, because the second half of the rule is there: a zone that keeps its switch must not take the stop
// a transfer causes for a queue that ran out, and start an album in the room you just left.
// ---------------------------------------------------------------------------
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadIndexFunctions } = require("../lib/extract");
const { createRadioChoice } = require("../../lib/radio-choice");
const { createRadioGate, LEFT_MS } = require("../../lib/radio-gate");
const { createRadioTransfer } = require("../../lib/radio-transfer");
const { createTuning } = require("../../lib/radio-tuning");
const { radioDecision, radioQueueFloor } = require("../../lib/radio");

const song = (/** @type {string} */ line1) => ({ three_line: { line1, line2: "Infected Mushroom", line3: "Album" } });

function rig(settings = {}) {
  let clock = 1000000;
  const store = { ...settings }, started = [], prev = {}, asked = [];
  const zones = {
    phone: { zone_id: "phone", display_name: "Phone", state: "playing", queue_items_remaining: 6, now_playing: song("Guitarmass"), settings: { auto_radio: false } },
    pc: { zone_id: "pc", display_name: "Headset", state: "stopped", queue_items_remaining: 0, settings: { auto_radio: false } },
  };
  let handle;
  const gate = createRadioGate({ handle: id => handle(zones[id]), zoneOf: id => id, zone: id => zones[id], now: () => clock,
    setTimer: () => ({}), clearTimer() {} });
  const choice = createRadioChoice({ load: () => store, save: patch => Object.assign(store, patch), zones: () => zones,
    settingsOf: z => z.settings, connected: () => true, forget: gate.forget, start: id => handle(zones[id], false, true),
    change: (id, patch, cb) => asked.push({ id, patch, cb }), accepted: (z, patch) => Object.assign(z.settings, patch) });
  const moves = [];
  const transfer = createRadioTransfer({ enabled: { has: choice.runs }, wanted: choice.has, releaseRoonRadio: choice.standDown,
    move: (from, to, done) => moves.push(done), ready: () => true, reset: id => { gate.forget(id); delete prev[id]; }, left: gate.left,
    refresh: id => handle(zones[id], true) });
  handle = loadIndexFunctions(["handleRadioZone"], { radioZones: choice, radioTransfer: transfer, desktopRadio: { waiting: () => false },
    recovery: { busy: () => false }, radioGate: gate, forgetRadioZone: gate.forget, zonePrevState: prev, albumDiscovery: { prepare() {} },
    radioQueueFloor, radioDecision, resumeStranded() {}, radioTopUp: (id, mode) => started.push([id, mode]) }).handleRadioZone;
  /** A push from Roon. */
  const push = (id, change) => { zones[id] = { ...zones[id], ...change }; handle(zones[id]); };
  handle(zones.phone, true); handle(zones.pc, true);
  return { store, zones, choice, transfer, moves, started, asked, push, tick: ms => { clock += ms; } };
}
const STOPPED = { state: "stopped", queue_items_remaining: 0, now_playing: null };

test("on for every zone from the start: a new zone, a new id, and one an older version had taken off", () => {
  const { choice } = rig({ radioZones: ["pc"] });   // the owner's file on 2026-12-29: the phone gone from the list
  for (const id of ["pc", "phone", "made-just-now"]) assert.equal(choice.has(id), true, id);
  assert.equal(choice.has(""), false);
  assert.equal(choice.has(undefined), false);
});

test("THE one: the queue comes home, then plain Play on the phone: its radio still goes on", () => {
  const w = rig();
  w.push("phone", { state: "paused" });
  w.transfer.transfer("phone", "pc", assert.ifError);
  w.push("phone", STOPPED);
  w.push("pc", { state: "paused", queue_items_remaining: 6, now_playing: song("Guitarmass") });
  w.moves[0](null);
  assert.deepEqual([w.choice.report("phone").own, w.choice.report("pc").own], [true, true]);
  assert.equal(w.store.radioOff, undefined, "nothing written: nobody touched the switch");
  assert.deepEqual(w.started, []);
  w.push("phone", { state: "playing", queue_items_remaining: 1, now_playing: song("Later") });
  assert.deepEqual(w.started, [["phone", "queue"]]);
});

test("a zone whose queue was moved away starts nothing, whether its stop comes before or after Roon's answer", () => {
  for (const late of [false, true]) {
    const w = rig();
    w.transfer.transfer("phone", "pc", assert.ifError);
    if (!late) w.push("phone", STOPPED);
    w.moves[0](null);
    if (late) {
      w.push("phone", { queue_items_remaining: 1 });   // a push from before the move
      w.push("phone", STOPPED);
    }
    w.push("phone", STOPPED);
    w.tick(LEFT_MS * 100);
    w.push("phone", STOPPED);
    assert.deepEqual(w.started, [], late ? "after" : "before");
    // Played there again, and that queue runs out: an ordinary end once more.
    w.push("phone", { state: "playing", queue_items_remaining: 5, now_playing: song("Guitarmass") });
    w.push("phone", STOPPED);
    assert.deepEqual(w.started, [["phone", "play"]]);
  }
});

test("a zone whose stop is never reported is not held for good", () => {
  for (const again of [w => w.push("phone", { now_playing: song("Another"), queue_items_remaining: 1 }),
    w => { w.tick(LEFT_MS); w.push("phone", { queue_items_remaining: 1 }); }]) {
    const w = rig();
    w.transfer.transfer("phone", "pc", assert.ifError);
    w.moves[0](null);
    assert.deepEqual(w.started, []);
    again(w);
    assert.deepEqual(w.started, [["phone", "queue"]]);
  }
});

test("Roon Radio only makes it wait; a stop meanwhile starts nothing when Roon Radio goes off", () => {
  const w = rig();
  w.push("phone", { settings: { auto_radio: true }, queue_items_remaining: 1 });
  assert.deepEqual(w.choice.report("phone"), { own: false, roon: true });
  assert.equal(w.choice.has("phone"), true);
  w.push("phone", STOPPED);
  w.push("phone", { settings: { auto_radio: false } });
  assert.deepEqual(w.choice.report("phone"), { own: true, roon: false });
  assert.deepEqual(w.started, []);
  w.push("phone", { state: "playing", queue_items_remaining: 1, now_playing: song("Later") });
  assert.deepEqual(w.started, [["phone", "queue"]]);
  assert.equal(w.store.radioOff, undefined);
});

test("your own switch: off is kept through transfers and restarts, on starts an empty zone once Roon Radio lets go", () => {
  const w = rig();
  let radios;
  w.choice.set("pc", false, "test", r => { radios = r; });
  assert.deepEqual(radios, { own: false, roon: false });
  assert.deepEqual(w.store.radioOff, ["pc"]);
  w.transfer.transfer("phone", "pc", assert.ifError);
  w.moves[0](null);
  assert.equal(w.choice.has("pc"), false, "music arriving does not switch it on either");
  assert.equal(rig(JSON.parse(JSON.stringify(w.store))).choice.has("pc"), false);

  w.zones.pc.settings.auto_radio = true;
  radios = undefined;
  w.choice.set("pc", true, "test", r => { radios = r; });
  assert.equal(radios, undefined, "waits for Roon");
  w.push("pc", {});   // still Roon Radio's until it answers: not a zone to give up
  w.asked[0].cb(null);
  assert.deepEqual(radios, { own: true, roon: false });
  assert.deepEqual(w.started, [["pc", "play"]]);
  assert.deepEqual(w.store.radioOff, []);
});

test("Roon refusing to turn its radio off leaves ours switched on and waiting, and starts nothing", () => {
  const w = rig({ radioOff: ["pc"] });
  w.zones.pc.settings.auto_radio = true;
  let radios;
  w.choice.set("pc", true, "test", r => { radios = r; });
  w.asked[0].cb("refused");
  assert.deepEqual(radios, { own: false, roon: true });
  assert.equal(w.choice.has("pc"), true);
  assert.deepEqual(w.started, []);
});

test("Roon's settings page shows your choice, so saving it while Roon Radio is on switches nothing off", () => {
  const w = rig(), values = {}, layout = [];
  w.zones.phone.settings.auto_radio = true;
  createTuning(() => ({}), () => true).addLayout(layout, values, w.zones, w.choice);
  assert.deepEqual([values.radio_phone, values.radio_pc], ["yes", "yes"]);
  const row = layout.find(l => l.setting === "radio_phone");
  assert.match(row.values.find(v => v.value === "yes").title, /waiting while Roon Radio is on/);
});

test("the route: only a plain true or false changes it", () => {
  const w = rig(), handlers = {};
  w.choice.routes({ get: (p, h) => { handlers.get = h; }, post: (p, h) => { handlers.post = h; } });
  const ask = (verb, req) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; } };
    handlers[verb](req, res);
    return res;
  };
  for (const body of [undefined, {}, { zone: "pc" }, { zone: "pc", enabled: "false" }]) assert.equal(ask("post", { body }).code, 400);
  assert.equal(w.store.radioOff, undefined);
  assert.deepEqual(ask("post", { body: { zone: "pc", enabled: false } }).body, { ok: true, enabled: false, radios: { own: false, roon: false } });
  assert.deepEqual(ask("get", { query: { zone: "pc" } }).body, { enabled: false, off: ["pc"] });
  assert.equal(ask("get", { query: { zone: "phone" } }).body.enabled, true);
});
