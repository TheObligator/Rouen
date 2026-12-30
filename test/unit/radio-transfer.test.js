"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRadioTransfer } = require("../../lib/radio-transfer");
const { mountTransferZone } = require("../../lib/routes/transfer-zone");
const { createHandover } = require("../../lib/phone/handover");

function setup(ids = ["pc", "kitchen"]) {
  const enabled = new Set(ids);
  const calls = [], released = [], refreshed = [], reset = [], left = [];
  const radio = createRadioTransfer({
    // Read only: a transfer that could write the switches is what turned the phone's off (2.1.1-t86).
    enabled: { has: id => enabled.has(id) }, wanted: id => enabled.has(id),
    move: (a,b,done) => calls.push({a,b,done}),
    releaseRoonRadio: (id,done) => { released.push(id); done(); },
    ready: () => true,
    reset: id => reset.push(id), left: id => left.push(id),
    refresh: id => refreshed.push(id),
  });
  return { radio, enabled, calls, released, refreshed, reset, left };
}

test("a zone picker move leaves every switch alone, and looks at both zones again once Roon confirms", () => {
  const w = setup(["pc", "phone", "kitchen"]);
  let post, result;
  mountTransferZone({ post: (_,fn) => { post = fn; } }, {
    connected: () => true, zones: () => ({}), transfer: w.radio.transfer,
  });
  post({body:{from_zone:"pc", to_zone:"phone"}}, {json: r => {result=r;}});
  assert.equal(w.radio.pending("pc"), true);
  assert.equal(w.radio.pending("phone"), true);
  assert.equal(w.radio.pending("kitchen"), false);
  assert.deepEqual(w.reset, []);
  w.calls[0].done(null);
  assert.deepEqual(result, {ok:true});
  assert.deepEqual([...w.enabled], ["pc","phone","kitchen"]);
  assert.deepEqual(w.reset, ["pc","phone"]);
  assert.deepEqual(w.left, ["pc"], "the zone left behind starts nothing");
  assert.deepEqual(w.refreshed, ["pc","phone"]);
  assert.equal(w.radio.pending("pc"), false);
  assert.equal(w.radio.pending("phone"), false);
});

test("a refused move, overlapping request or same-zone move changes nothing", () => {
  const w = setup();
  w.radio.transfer("pc","phone", err => assert.equal(err, "offline"));
  w.radio.transfer("phone","kitchen", err => assert.match(err, /in progress/));
  w.radio.transfer("pc","pc", assert.ifError);
  w.calls[0].done("offline");
  assert.deepEqual([...w.enabled], ["pc","kitchen"]);
  assert.equal(w.calls.length, 1);
  assert.deepEqual([w.reset, w.left], [[], []]);
  assert.equal(w.radio.pending("pc"), false);
});

test("Roon Radio is turned off in the new zone only when ours was running and is switched on there", () => {
  for (const [ids, expected] of [[[], []], [["phone"], []], [["pc"], []], [["pc","phone"], ["phone"]]]) {
    const w = setup(ids);
    w.radio.transfer("pc","phone",assert.ifError);
    w.calls[0].done(null);
    assert.deepEqual(w.released, expected, ids.join());
    assert.deepEqual([...w.enabled], ids);
    assert.deepEqual(w.left, ["pc"]);
  }
});

test("Roon Radio on in the new zone is still turned off: switched on there is enough, running is not needed", () => {
  const released = [];
  const radio = createRadioTransfer({ enabled: { has: id => id === "pc" }, wanted: () => true, move: (a,b,done) => done(null),
    releaseRoonRadio: (id,done) => { released.push(id); done(); }, ready: () => true, reset() {}, left() {}, refresh() {} });
  radio.transfer("pc","phone",assert.ifError);
  assert.deepEqual(released, ["phone"]);
});

test("wait for Roon Radio to release the destination, and finish the move when it refuses", () => {
  const w = setup(["pc","phone"]);
  let release, finished = false;
  const left = [];
  const radio = createRadioTransfer({
    enabled: w.enabled, wanted: () => true, move: (a,b,done) => done(null),
    releaseRoonRadio: (id,done) => { release = done; },
    ready: () => false, reset() {}, left: id => left.push(id), refresh() {},
  });
  radio.transfer("pc","phone", err => { assert.ifError(err); finished = true; });
  assert.equal(finished, false);
  release();
  assert.equal(finished, true);
  assert.deepEqual(left, ["pc"]);
});

test("phone take and give leave both switches on and playback paused", async (t) => {
  const w = setup(["pc","phone"]);
  const id = "a".repeat(32);
  const zones = {
    pc: {zone_id:"pc", display_name:"PC", state:"playing", now_playing:{three_line:{line1:"Track 2"}}},
    phone: {zone_id:"phone", display_name:"My phone", state:"stopped",
      outputs:[{output_id:"speaker", display_name:"My phone", source_controls:[{display_name:"Rouen Pixel"}]}]},
  };
  const devices = require("../../lib/phone/devices").createDevices({ host: () => "h",
    makePlayer: () => ({zoneName:"Rouen Pixel", start() {}, stop() {}, info: () => ({})}) });
  t.after(() => devices.stopAll());
  devices.hello({device_id:id, name:"Pixel", quality:"opus"});
  let tick;
  const h = createHandover({
    zones: () => zones, devices,
    settings: {load: () => ({transferQueue:{out:true,in:true,homeZone:"pc"}})},
    every: fn => {tick=fn;}, sleep: async () => {}, log: () => {},
    control: (z,op,done) => {assert.equal(op,"pause"); zones[z].state="paused"; done(null);},
    transfer: (from,to,done) => {
      w.radio.transfer(from,to,done);
      zones[to].now_playing = zones[from].now_playing;
      zones[to].state = "playing";
      zones[from].now_playing = null;
      zones[from].state = "stopped";
      w.calls.at(-1).done(null);
    },
  });
  tick();
  assert.equal((await h.take(id)).body.moved,true);
  assert.equal(zones.phone.state,"paused");
  assert.deepEqual(w.left,["pc"]);
  assert.equal((await h.give(id)).body.moved,true);
  assert.equal(zones.pc.state,"paused");
  assert.deepEqual(w.left,["pc","phone"]);
  assert.deepEqual([...w.enabled],["pc","phone"]);
});
