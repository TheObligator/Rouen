"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRadioTransfer } = require("../../lib/radio-transfer");
const { mountTransferZone } = require("../../lib/routes/transfer-zone");
const { createHandover } = require("../../lib/phone/handover");

function setup(ids = ["pc", "kitchen"]) {
  const enabled = new Set(ids);
  const calls = [], saved = [], refreshed = [], reset = [];
  const radio = createRadioTransfer({
    enabled,
    move: (a,b,done) => calls.push({a,b,done}),
    releaseRoonRadio: (id,done) => done(),
    ready: () => true,
    reset: id => reset.push(id),
    persist: () => saved.push([...enabled].sort()),
    refresh: id => refreshed.push(id),
  });
  return { radio, enabled, calls, saved, refreshed, reset };
}

test("zone picker moves radio only after Roon confirms, without touching other rooms", () => {
  const w = setup();
  let post, result;
  mountTransferZone({ post: (_,fn) => { post = fn; } }, {
    connected: () => true, zones: () => ({}), transfer: w.radio.transfer,
  });
  post({body:{from_zone:"pc", to_zone:"phone"}}, {json: r => {result=r;}});
  assert.equal(w.radio.pending("pc"), true);
  assert.equal(w.radio.pending("phone"), true);
  assert.equal(w.radio.pending("kitchen"), false);
  assert.deepEqual(w.saved, []);
  w.calls[0].done(null);
  assert.deepEqual(result, {ok:true});
  assert.deepEqual(w.saved, [["kitchen","phone"]]);
  assert.deepEqual(w.reset, ["pc","phone"]);
  assert.deepEqual(w.refreshed, ["phone"]);
  assert.equal(w.radio.pending("pc"), false);
  assert.equal(w.radio.pending("phone"), false);
});

test("a refused move, overlapping request or same-zone move cannot steal radio", () => {
  const w = setup();
  w.radio.transfer("pc","phone", err => assert.equal(err, "offline"));
  w.radio.transfer("phone","kitchen", err => assert.match(err, /in progress/));
  w.radio.transfer("pc","pc", assert.ifError);
  w.calls[0].done("offline");
  assert.deepEqual([...w.enabled], ["pc","kitchen"]);
  assert.equal(w.calls.length, 1);
  assert.deepEqual(w.saved, []);
  assert.equal(w.radio.pending("pc"), false);
});

test("no radio on the source leaves the destination setting alone", () => {
  for (const ids of [[], ["phone"]]) {
    const w = setup(ids);
    w.radio.transfer("pc","phone",assert.ifError);
    w.calls[0].done(null);
    assert.deepEqual([...w.enabled], ids);
    assert.deepEqual(w.saved, []);
  }
});

test("both radios already enabled leaves only the receiver enabled", () => {
  const w = setup(["phone","pc"]);
  w.radio.transfer("pc","phone",assert.ifError);
  w.calls[0].done(null);
  assert.deepEqual(w.saved, [["phone"]]);
});

test("wait for Roon Radio to release the destination and respect a refusal", () => {
  const enabled = new Set(["pc"]);
  let release, finished = false;
  const radio = createRadioTransfer({
    enabled, move: (a,b,done) => done(null),
    releaseRoonRadio: (id,done) => { release = done; },
    ready: () => false, reset: assert.fail, persist: assert.fail, refresh: () => {},
  });
  radio.transfer("pc","phone", err => { assert.ifError(err); finished = true; });
  assert.equal(finished, false);
  release();
  assert.equal(finished, true);
  assert.deepEqual([...enabled], ["pc"]);
});

test("phone take and give move radio both ways and leave playback paused", async (t) => {
  const w = setup(["pc"]);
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
  assert.deepEqual([...w.enabled],["phone"]);
  assert.equal((await h.give(id)).body.moved,true);
  assert.equal(zones.pc.state,"paused");
  assert.deepEqual(w.saved,[["phone"],["pc"]]);
});
