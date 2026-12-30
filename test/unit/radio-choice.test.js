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
const { loadIndexFunctions, indexSource } = require("../lib/extract");
const { createRadioChoice } = require("../../lib/radio-choice");
const { createRadioGate, LEFT_MS } = require("../../lib/radio-gate");
const { createDesktopRadio } = require("../../lib/radio-desktop");
const { createRadioTransfer } = require("../../lib/radio-transfer");
const { createTuning } = require("../../lib/radio-tuning");
const { radioDecision, radioQueueFloor } = require("../../lib/radio");

const song = (/** @type {string} */ line1) => ({ three_line: { line1, line2: "Infected Mushroom", line3: "Album" } });

function rig(settings = {}) {
  let clock = 1000000;
  /** @type {Array<{ at: number, fn: () => void }>} */
  let timers = [];
  const later = (fn, ms) => { const t = { at: clock + ms, fn }; timers.push(t); return t; };
  const cancel = t => { timers = timers.filter(x => x !== t); };
  const store = { ...settings }, started = [], prev = {}, asked = [], redrawn = [];
  const zones = {
    phone: { zone_id: "phone", display_name: "Phone", state: "playing", queue_items_remaining: 6, now_playing: song("Guitarmass"), settings: { auto_radio: false } },
    pc: { zone_id: "pc", display_name: "Headset", state: "stopped", queue_items_remaining: 0, settings: { auto_radio: false } },
  };
  let handle;
  const gate = createRadioGate({ handle: id => handle(zones[id]), settled: id => handle(zones[id], true), zoneOf: id => id,
    now: () => clock, setTimer: later, clearTimer: cancel });
  const choice = createRadioChoice({ now: () => clock, load: () => store, save: patch => Object.assign(store, patch), zones: () => zones,
    settingsOf: z => z.settings, connected: () => true, forget: gate.forget, changed: () => redrawn.push(choice.has("pc")), start: id => handle(zones[id], false, true),
    change: (id, patch, cb) => asked.push({ id, patch, cb }), accepted: (z, patch) => Object.assign(z.settings, patch) });
  const moves = [];
  const transfer = createRadioTransfer({ enabled: { has: choice.runs }, wanted: choice.has, releaseRoonRadio: choice.standDown,
    move: (from, to, done) => moves.push(done), ready: () => true, reset: id => { gate.forget(id); delete prev[id]; }, left: gate.left,
    refresh: id => handle(zones[id], true) });
  const desktop = createDesktopRadio({ enabled: { has: choice.runs }, pending: transfer.pending, follow: transfer.follow,
    resume: id => handle(zones[id]), later, cancel });
  handle = loadIndexFunctions(["handleRadioZone"], { radioZones: choice, radioTransfer: transfer, desktopRadio: desktop,
    recovery: { busy: () => false }, radioGate: gate, forgetRadioZone: gate.forget, zonePrevState: prev, albumDiscovery: { prepare() {} },
    radioQueueFloor, radioDecision, resumeStranded() {}, radioTopUp: (id, mode) => started.push([id, mode]) }).handleRadioZone;
  /** A push from Roon. */
  const push = (id, change) => { zones[id] = { ...zones[id], ...change }; desktop.observe(zones[id]); handle(zones[id]); };
  for (const z of [zones.phone, zones.pc]) { desktop.observe(z, true); handle(z, true); }
  return { store, zones, choice, transfer, moves, started, asked, redrawn, push, tick: ms => {
    clock += ms;
    for (let t; (t = timers.filter(x => x.at <= clock).sort((a, b) => a.at - b.at)[0]);) { cancel(t); t.fn(); }
  } };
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
  w.tick(LEFT_MS);
  assert.deepEqual(w.started, [["phone", "queue"]]);
});

test("a zone whose queue was moved away starts nothing, in whatever order Roon reports it", () => {
  const stale = { state: "playing", queue_items_remaining: 1, now_playing: song("Guitarmass") };
  const orders = {
    "the stop before the answer": [STOPPED, "answer"],
    "the stop after it": ["answer", STOPPED],
    "no song a moment before the stop": ["answer", { now_playing: null }, STOPPED],
    "the next song a moment before the stop": ["answer", { ...stale, now_playing: song("Next") }, STOPPED],
    "a push from before the move after its stop": [STOPPED, "answer", stale, STOPPED],
    "the new zone's push with the stop": ["answer", STOPPED, "arrives"],
  };
  for (const [name, events] of Object.entries(orders)) {
    const w = rig();
    w.transfer.transfer("phone", "pc", assert.ifError);
    for (const e of events) {
      if (e === "answer") w.moves[0](null);
      else if (e === "arrives") w.push("pc", { state: "playing", queue_items_remaining: 6, now_playing: song("Guitarmass") });
      else w.push("phone", e);
      w.tick(50);
    }
    for (const ms of [3000, LEFT_MS, LEFT_MS * 100]) { w.tick(ms); w.push("phone", STOPPED); w.tick(5000); }
    assert.deepEqual(w.started, [], name);
    // Played there again, and that queue runs out: an ordinary end once more.
    w.push("phone", { state: "playing", queue_items_remaining: 5, now_playing: song("Guitarmass") });
    w.push("phone", STOPPED);
    w.tick(5000);
    assert.deepEqual(w.started, [["phone", "play"]], name);
  }
});

test("something played there straight after the move gets its radio, though its song brings no push of its own", () => {
  for (const title of ["Guitarmass", "Another"]) for (const stop of [true, false]) {
    const w = rig();
    w.transfer.transfer("phone", "pc", assert.ifError);
    w.moves[0](null);
    if (stop) w.push("phone", STOPPED);
    w.tick(2000);
    w.push("phone", { state: "playing", queue_items_remaining: 1, now_playing: song(title) });
    assert.deepEqual(w.started, []);
    w.tick(LEFT_MS);
    assert.deepEqual(w.started, [["phone", "queue"]], title);
    w.push("phone", STOPPED);
    w.tick(5000);
    assert.deepEqual(w.started, [["phone", "queue"], ["phone", "play"]], title);
  }
});

test("a move Rouen made is not followed a second time when the feed shows it", () => {
  const w = rig();
  w.transfer.transfer("phone", "pc", assert.ifError);
  w.moves[0](null);
  let again = 0;
  const said = console.log;
  console.log = line => { if (/followed external/.test(line)) again++; };
  try {
    w.push("phone", STOPPED);
    w.push("pc", { state: "playing", queue_items_remaining: 6, now_playing: song("Guitarmass") });
    w.tick(5000);
  } finally { console.log = said; }
  assert.equal(again, 0);
});

test("a connection lost while Roon Radio is being turned off does not leave the zone half ours", () => {
  const w = rig();
  w.zones.phone.settings.auto_radio = true;
  w.choice.set("phone", true, "test", () => assert.fail("never answered"));
  w.tick(30000);
  w.push("phone", STOPPED);
  w.tick(5000);
  w.push("phone", { settings: { auto_radio: false } });
  assert.deepEqual(w.started, []);
});

test("a switch that could not be saved is put back and said so", () => {
  const store = { radioOff: ["pc"] };
  const choice = createRadioChoice({ load: () => store, save: patch => { Object.assign(store, patch); return false; }, zones: () => ({}),
    settingsOf: () => ({}), connected: () => true, changed() {}, forget: assert.fail, start: assert.fail, change: assert.fail, accepted: assert.fail });
  let saved;
  choice.set("phone", false, "test", (_, ok) => { saved = ok; });
  assert.equal(saved, false);
  assert.deepEqual([choice.has("phone"), choice.has("pc")], [true, false]);
});

test("index.js gives each part the switch it needs: chosen, or running", () => {
  const src = indexSource();
  assert.match(src, /const radioRuns = \{ has: radioZones\.runs \};/);
  assert.match(src, /enabled: radioRuns, wanted: radioZones\.has,/);
  assert.match(src, /releaseRoonRadio: radioZones\.standDown,/);
  assert.match(src, /left: radioLeft,/);
  assert.match(src, /enabled: radioRuns, pending: radioTransfer\.pending/);
  assert.match(src, /radio: radioRuns, pending: radioTransfer\.pending/);
  assert.match(src, /settled: \(zid\) => handleRadioZone\(zones\[zid\], true\)/);
  assert.match(src, /report: radioZones\.report, stop: forgetRadioZone \}/, "Roon Radio on changes no switch");
  assert.match(src, /if \(\(enabled \|\| v === "no"\) && radioZones\.has\(zoneId\) !== enabled\) radioZones\.set\(/, "Roon's page: chosen, and only yes or no");
  assert.equal(src.match(/radioZones\.set\(/g).length, 1, "nothing else in index.js writes the switch");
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

test("Roon's settings page is drawn again with the new value after every change, so an open one cannot put it back", () => {
  const w = rig();
  w.choice.set("pc", false, "Rouen's settings");
  assert.deepEqual(w.redrawn, [false]);
  w.choice.set("pc", true, "Rouen's settings");
  assert.deepEqual(w.redrawn, [false, true]);
  assert.match(indexSource(), /changed: refreshSettings, start: id => handleRadioZone/);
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
