"use strict";
// ---------------------------------------------------------------------------
// The zone reads (lib/routes/zones.js), moved out of index.js unchanged in v1.9.64: what each answers from the
// official API's zones and outputs, read anew on every request (index.js replaces them whole when the Core comes or
// goes). zoneSettings and outputInfo themselves are tested in zonemodes.test.js.
// ---------------------------------------------------------------------------

const test = require("node:test");
const assert = require("node:assert/strict");
const { mountZoneReads } = require("../../lib/routes/zones");

function rig(state, more = {}) {
  const routes = {};
  const app = { get: (p, h) => { routes[p] = h; } };
  let noted = 0;
  mountZoneReads(app, { connected: () => state.core, zones: () => state.zones, outputs: () => state.outputs,
    zoneSettings: (z) => ({ shuffle: !!(z && z.settings && z.settings.shuffle), loop: "disabled", auto_radio: false }),
    noteLibraryClient: () => { noted++; }, creditLinks: (c) => (c ? [{ name: c, linkable: false }] : []), ...more });
  const call = (p, query = {}) => {
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    routes[p]({ query }, res);
    return res;
  };
  return { call, noted: () => noted };
}

const KITCHEN = { zone_id: "z2", display_name: "Kitchen", state: "stopped", outputs: [{ output_id: "o2", zone_id: "z2", display_name: "Kitchen" }] };
const HIFI = { zone_id: "z1", display_name: "HiFi", state: "playing", settings: { shuffle: true }, queue_items_remaining: 4,
  is_play_allowed: false, is_pause_allowed: true, is_next_allowed: true, is_previous_allowed: true, is_seek_allowed: true,
  outputs: [{ output_id: "o1", zone_id: "z1", display_name: "DAC", is_muted: true, volume: { value: 30, min: 0, max: 100, step: 1, type: "number" } }],
  now_playing: { seek_position: 12, length: 200, image_key: "k1", three_line: { line1: "River", line2: "Joni Mitchell", line3: "Blue" }, one_line: { line1: "River" } } };

test("/api/zones and /api/outputs: sorted by name, each zone's settings and outputs; outputs from the zones when none cached", () => {
  const state = { core: {}, zones: { z1: HIFI, z2: KITCHEN }, outputs: {} };
  const w = rig(state);
  const z = w.call("/api/zones").body.zones;
  assert.deepEqual(z.map((x) => [x.display_name, x.state, x.settings.shuffle]), [["HiFi", "playing", true], ["Kitchen", "stopped", false]]);
  assert.deepEqual(z[0].outputs[0], { output_id: "o1", zone_id: "z1", display_name: "DAC", can_group_with_output_ids: null, source_controls: [] });
  const o = w.call("/api/outputs").body.outputs;
  assert.deepEqual(o.map((x) => [x.display_name, x.zone_name]), [["DAC", "HiFi"], ["Kitchen", "Kitchen"]]);
  state.outputs = { o9: { output_id: "o9", zone_id: "z2", display_name: "Patio" } };
  assert.deepEqual(w.call("/api/outputs").body.outputs.map((x) => [x.display_name, x.zone_name]), [["Patio", "Kitchen"]],
    "the outputs cache, read anew, not used when it has outputs");
  state.core = null;
  assert.equal(w.call("/api/outputs").code, 503);
});

test("/api/zone-state: one zone as the screens poll it; none named or unknown is null; not paired is 503; noted as looking", () => {
  const state = { core: {}, zones: { z1: HIFI }, outputs: {} };
  const w = rig(state);
  const r = w.call("/api/zone-state", { zone: "z1" }).body.zone;
  assert.deepEqual([r.state, r.is_play_allowed, r.is_pause_allowed, r.queue_items_remaining], ["playing", false, true, 4]);
  assert.deepEqual(r.outputs, [{ output_id: "o1", display_name: "DAC", is_muted: true, volume: { value: 30, min: 0, max: 100, step: 1, soft_limit: undefined, type: "number" } }]);
  assert.deepEqual(r.now_playing, { line1: "River", line2: "Joni Mitchell", line3: "Blue", artists: [{ name: "Joni Mitchell", linkable: false }],
    image_key: "k1", length: 200, seek_position: 12, format: null });
  assert.deepEqual(w.call("/api/zone-state", { zone: "nope" }).body, { zone: null });
  assert.deepEqual(w.call("/api/zone-state").body, { zone: null });
  assert.equal(w.noted(), 3, "a poll not counted as someone looking");
  state.core = null;
  assert.equal(w.call("/api/zone-state", { zone: "z1" }).code, 503);
});

test("/api/zone-state: a phone's zone says what it is hearing, for Now playing's badge (v1.9.72-t11)", () => {
  const state = { core: {}, zones: { z1: HIFI }, outputs: {} };
  const asked = [];
  const w = rig(state, { phoneFormat: (z) => { asked.push(z.zone_id); return { kind: "opus", text: "256kbps" }; } });
  assert.deepEqual(w.call("/api/zone-state", { zone: "z1" }).body.zone.now_playing.format, { kind: "opus", text: "256kbps" });
  assert.deepEqual(asked, ["z1"]);
});

test("only an opted-in read gets a preview, separate from Roon's true state",()=>{
  const {call}=rig({core:{},zones:{z2:KITCHEN},outputs:{}},{preview:id=>({id})});
  assert.equal(call("/api/zone-state",{zone:"z2"}).body.zone.resume,undefined);
  const z=call("/api/zone-state",{zone:"z2",resume:"1"}).body.zone;
  assert.deepEqual(z.resume,{id:"z2"});
  assert.equal(z.state,"stopped");
  assert.equal(z.now_playing,null);
});

test("the phone identity survives a custom Roon name and source controls without a control key", (t) => {
  const { createDevices } = require("../../lib/phone/devices");
  const phones = createDevices({ host: () => "h", makePlayer: () => ({ zoneName: "Rouen Pixel", start() {}, stop() {} }) });
  t.after(() => phones.stopAll());
  phones.hello({ device_id: "a".repeat(32), name: "Pixel", quality: "opus" });
  const out = { output_id: "o", zone_id: "z", display_name: "My phone", source_controls: [{ display_name: "Rouen Pixel" }] };
  const zones = { z: { zone_id: "z", display_name: "My phone", outputs: [out] }, z2: KITCHEN };
  const { call } = rig({ core: {}, zones, outputs: { o: out } }, { phoneName: z => phones.phoneName(z, zones) });
  const list = call("/api/zones").body.zones;
  assert.equal(list[0].phone_zone, null);
  assert.equal(list[1].display_name, "My phone");
  assert.equal(list[1].phone_zone, "Rouen Pixel");
  assert.deepEqual(list[1].outputs[0].source_controls, []);
  assert.equal(call("/api/outputs").body.outputs[0].phone_zone, "Rouen Pixel");
});

test("a phone prefetch keeps the audible title and clock while Roon shows the next song", t => {
  const { createDevices } = require("../../lib/phone/devices");
  let now = 1000;
  const phones = createDevices({ host: () => "h", now: () => now,
    makePlayer: () => ({ running: true, zoneName: "Rouen Pixel", start() {}, stop() {}, info() { return {}; } }) });
  t.after(() => phones.stopAll());
  const id = "b".repeat(32), link_id = "a".repeat(32);
  phones.hello({ device_id: id, link_id, name: "Pixel", quality: "opus" });
  const old = { three_line: { line1: "An Encounter", line2: "The 1975" }, image_key: "old", length: 75 };
  const zone = { zone_id: "z", display_name: "Rouen Pixel", state: "playing", now_playing: old };
  const zones = { z: zone };
  const { call } = rig({ core: {}, zones }, { audible: z => phones.audible(z, zones) });
  const read = () => call("/api/zone-state", { zone: "z" }).body.zone.now_playing;
  const report = (position, state = "playing", session = 1) => phones.observePlayout(id,
    { session, position, state, link_id, buffered: 910000 }, { end: 890738, early: position > 875738 }, zones);
  report(872738);
  now += 5000;
  zone.now_playing = { three_line: { line1: "Heart Out" }, image_key: "new", length: 220, seek_position: 0 };
  assert.equal(read().line1, "An Encounter");
  assert.equal(read().image_key, "old");
  assert.equal(read().seek_position, 62);
  assert.equal(zone.now_playing.three_line.line1, "Heart Out");
  report(879738, "buffering");
  now += 6000;
  assert.equal(read().seek_position, 64);
  report(889738);
  now += 1000;
  assert.equal(read().line1, "Heart Out");
  report(890775);
  assert.equal(read().line1, "Heart Out");
  zone.now_playing = old;
  report(875738);
  zone.now_playing = { three_line: { line1: "Manual skip" }, length: 150 };
  report(0, "playing", 2);
  assert.equal(read().line1, "Manual skip");
});
