"use strict";
// v1.9.72-t5: the phones Rouen plays to (lib/phone/devices.js) and their API (lib/phone/routes.js; dev/design/
// android-app.md §4.10): hello, the commands long poll, a phone gone quiet leaving Roon, and every route's refusals.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDevices } = require("../../lib/phone/devices");
const { mountPhone, zoneNamed } = require("../../lib/phone/routes");

const ID = "0123456789abcdef0123456789abcdef";

/** A player that records what is asked of it; `send` is how it gives the phone a command. */
function fakePlayers() {
  const made = [];
  return { made, makePlayer: (o, send) => {
    const p = { o, send, running: false, starts: 0, stops: 0, reports: [], zoneName: "Rouen " + o.name,
      start() { this.running = true; this.starts++; }, stop() { this.running = false; this.stops++; },
      rename(n) { this.zoneName = "Rouen " + n; }, setQuality(q) { this.o.quality = q; },
      report(r) { this.reports.push(r); }, notes: [], note(w) { this.notes.push(w); },
      session: (n) => (n === 1 ? { n: 1, quality: "opus", pipeTo: (res, done) => { res.write(Buffer.from("OggS")); if (done) done({ sent: 4, why: "all sent" }); res.end(); } } : null),
      info: () => ({}) };
    made.push(p);
    return p;
  } };
}

test("hello starts the phone's player; a second hello renames it and changes its quality; no Core, no hello", (t) => {
  const P = fakePlayers();
  let host = null;
  const D = createDevices({ host: () => host, makePlayer: P.makePlayer });
  t.after(() => D.stopAll());
  assert.equal(D.hello({ device_id: ID, name: "Pixel", quality: "opus" }), null);
  host = "192.168.1.2";
  assert.deepEqual(D.hello({ device_id: ID, name: "Pixel", quality: "opus" }), { device_id: ID, zone_name: "Rouen Pixel", seq: 0, open: null });
  assert.equal(P.made[0].running, true);
  assert.equal(P.made[0].o.host, "192.168.1.2");
  assert.equal(D.hello({ device_id: ID, name: "Pixel 8", quality: "lossless" }).zone_name, "Rouen Pixel 8");
  assert.equal(P.made.length, 1);
  assert.equal(P.made[0].o.quality, "lossless");
});

test("the long poll: what is there comes at once, else it waits for the next; a phone that has not said hello is told to", async (t) => {
  const P = fakePlayers();
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  t.after(() => D.stopAll());
  assert.equal(D.poll(ID, 0, 1000), null);
  D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  P.made[0].send({ op: "open", session: 1, url: "/u", play: true });
  assert.deepEqual(await D.poll(ID, 0, 1000), { seq: 1, commands: [{ seq: 1, op: "open", session: 1, url: "/u", play: true }] });
  const waiting = D.poll(ID, 1, 5000);
  setTimeout(() => P.made[0].send({ op: "pause" }), 30);
  assert.deepEqual(await waiting, { seq: 2, commands: [{ seq: 2, op: "pause" }] });
  assert.deepEqual(await D.poll(ID, 2, 30), { seq: 2, commands: [] }, "nothing new in the wait: an empty answer");
  // The session playing is given again to a phone that says hello again (it restarted), paused as it is now.
  assert.deepEqual(D.hello({ device_id: ID, name: "Pixel", quality: "opus" }).open, { op: "open", session: 1, url: "/u", play: false });
});

test("a phone that has not polled for 45 s leaves Roon; its next poll brings it back", async (t) => {
  const P = fakePlayers();
  let clock = 0;
  const intervals = [];
  const timers = { setInterval: (f) => { intervals.push(f); return intervals.length; }, clearInterval() {}, setTimeout, clearTimeout };
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer, now: () => clock, timers });
  t.after(() => D.stopAll());
  D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  clock = 44000; intervals[0]();
  assert.equal(P.made[0].running, true);
  clock = 46000; intervals[0]();
  assert.equal(P.made[0].running, false);
  D.poll(ID, 0, 0);
  assert.equal(P.made[0].running, true);
});

/** The routes, called as Express would. */
function api(deps) {
  const routes = {};
  const app = { get: (p, h) => { routes["GET " + p] = h; }, post: (p, h) => { routes["POST " + p] = h; } };
  mountPhone(app, deps);
  return (method, p, { query = {}, body = {}, headers = {} } = {}) => new Promise((resolve) => {
    const res = { code: 200, headers: {}, chunks: [], set(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; },
      json(b) { resolve({ code: this.code, body: b }); }, write(b) { this.chunks.push(b); return true; },
      end() { resolve({ code: this.code, headers: this.headers, body: Buffer.concat(this.chunks).toString() }); }, on() {}, once() {} };
    Promise.resolve(routes[method + " " + p]({ query, body, headers }, res));
  });
}

test("phone diagnostics reflect the APK on the accepted link, never an older connection or a synthetic rejoin", async t => {
  const devices = createDevices({ host: () => "h", makePlayer: fakePlayers().makePlayer, now: () => 1700000000000 });
  t.after(() => devices.stopAll());
  const call = api({ devices, zones: () => ({}) });
  const hello = (android, link = "1", verify = false) => call("POST", "/api/phone/hello", { body: {
    device_id: ID, link_id: link.repeat(32), name: "Pixel", quality: "opus", android, verify,
  } });
  const report = async () => (await call("GET", "/api/debug/phones")).body.phones[0].android;
  const companion = { package_name: "app.rouen.android.player", version: "2.1.1-t48", version_code: 201001148 };
  assert.equal((await hello({ ...companion, extra: "ignore", reported_at: 123 })).code, 200);
  assert.deepEqual(await report(), { ...companion, kind: "companion", reported_at: 1700000000000 });
  const mirror = createDevices({ host: () => "h", makePlayer: fakePlayers().makePlayer });
  mirror.mirror(devices.registry());
  assert.deepEqual(mirror.list()[0].android, await report());
  const builtin = { ...companion, package_name: "app.rouen.android", version: "2.1.1-t49", version_code: 201001149 };
  await hello(builtin, "2");
  assert.equal((await hello(companion, "1", true)).code, 410);
  assert.deepEqual(await report(), { ...builtin, kind: "built-in", reported_at: 1700000000000 });
  devices.hello(devices.list()[0]);
  assert.equal(await report(), null);
  for (const invalid of [undefined, null, { ...companion, package_name: "unknown" }, { ...companion, version_code: -9 },
    { ...companion, version: "2\nforged" }, { ...companion, version: "0".repeat(1000) }]) {
    await hello(companion);
    assert.equal((await hello(invalid, "3")).code, 200);
    assert.equal(await report(), null);
  }
});

test("a replacement phone connection takes over the open queue and retires the old poll and pause", async (t) => {
  const P = fakePlayers(), asked = [];
  const devices = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  t.after(() => devices.stopAll());
  const call = api({ devices, zones: () => ({ z: { zone_id: "z", display_name: "Rouen Pixel" } }),
    control: (z, op, done) => { asked.push(op); done(null); } });
  const legacy = { device_id: ID }, first = { ...legacy, link_id: "1".repeat(32) }, next = { ...legacy, link_id: "2".repeat(32) };
  const hello = (link) => call("POST", "/api/phone/hello", { body: { ...link, name: "Pixel", quality: "opus" } });
  const poll = (link) => call("GET", "/api/phone/commands", { query: { ...link, after: 1, wait: 1000 } });
  const pause = (link) => call("POST", "/api/phone/control", { body: { ...link, op: "pause" } });
  await hello(legacy);
  P.made[0].send({ op: "open", session: 5, play: true });
  const pending = poll(legacy);
  assert.equal((await hello(first)).body.open.session, 5);
  const old = poll(first);
  await hello(next);
  assert.equal((await hello({...first, verify:true})).code,410);
  const active = poll(next);
  P.made[0].send({ op: "play" });
  assert.equal((await pending).code, 410);
  assert.equal((await old).code, 410);
  assert.deepEqual((await active).body.commands, [{ seq: 2, op: "play" }]);
  assert.equal((await poll(first)).code, 410);
  assert.equal((await pause(legacy)).code, 410);
  assert.equal((await pause(first)).code, 410);
  const body = { ...first, session: 5, position: 0, state: "paused" };
  assert.equal((await call("POST", "/api/phone/state", { body })).code, 410);
  assert.deepEqual(P.made[0].reports, []);
  assert.equal((await pause(next)).code, 200);
  assert.deepEqual(asked, ["pause"]);
  assert.equal(P.made.length, 1);
});

test("the routes: refusals, the session sent, Roon's metadata, and the phone's buttons asking Roon on its own zone", async (t) => {
  const P = fakePlayers();
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  t.after(() => D.stopAll());
  const zones = { z9: { zone_id: "z9", display_name: "Rouen Pixel", state: "playing",
    now_playing: { length: 300, seek_position: 12, image_key: "img1", three_line: { line1: "So What", line2: "Miles Davis", line3: "Kind of Blue" } } } };
  const asked = [];
  const call = api({ devices: D, zones: () => zones, control: (z, op, done) => { asked.push([z, op]); done(null); } });
  for (const bad of [{}, { device_id: "x", name: "a", quality: "opus" }, { device_id: ID, name: "", quality: "opus" }, { device_id: ID, name: "a", quality: "mp3" }]) {
    assert.equal((await call("POST", "/api/phone/hello", { body: bad })).code, 400, JSON.stringify(bad));
  }
  assert.equal((await call("GET", "/api/phone/commands", { query: { device_id: ID, after: "0", wait: "0" } })).code, 409);
  assert.equal((await call("POST", "/api/phone/hello", { body: { device_id: ID, name: "Pixel", quality: "opus" } })).code, 200);
  assert.equal((await call("GET", "/api/phone/commands", { query: { device_id: ID, after: "x" } })).code, 400);
  assert.deepEqual((await call("GET", "/api/phone/commands", { query: { device_id: ID, after: "0", wait: "0" } })).body, { seq: 0, commands: [] });
  assert.equal((await call("POST", "/api/phone/state", { body: { device_id: ID, session: 1, position: -1, state: "playing" } })).code, 400);
  assert.equal((await call("POST", "/api/phone/state", { body: { device_id: ID, session: 1, position: 5, state: "dancing" } })).code, 400);
  assert.deepEqual((await call("POST", "/api/phone/state", { body: { device_id: ID, session: 1, position: 5, state: "playing" } })).body, { ok: true });
  assert.deepEqual(P.made[0].reports, [{ coreRemaining: 288000, session: 1, position: 5, state: "playing" }]);
  const audio = await call("GET", "/api/phone/audio", { query: { device_id: ID, session: "1" } });
  assert.equal(audio.headers["Content-Type"], "audio/ogg");
  assert.equal(audio.body, "OggS");
  assert.equal((await call("GET", "/api/phone/audio", { query: { device_id: ID, session: "2" } })).code, 404);
  assert.deepEqual((await call("GET", "/api/phone/now", { query: { device_id: ID } })).body,
    { zone_id: "z9", state: "playing", title: "So What", artist: "Miles Davis", album: "Kind of Blue", image_key: "img1", length: 300, seek: 12 });
  assert.equal((await call("POST", "/api/phone/control", { body: { device_id: ID, op: "dance" } })).code, 400);
  assert.deepEqual((await call("POST", "/api/phone/control", { body: { device_id: ID, op: "next" } })).body, { ok: true });
  assert.deepEqual(asked, [["z9", "next"]]);
  delete zones.z9;
  const missing = await call("POST", "/api/phone/control", { body: { device_id: ID, op: "pause" } });
  assert.equal(missing.code, 404);
  assert.match(missing.body.error, /enable it in Roon, Settings → Audio/);
  assert.equal(zoneNamed({ a: { display_name: "x", outputs: [{ display_name: "Rouen Pixel" }] } }, "Rouen Pixel").display_name, "x");
});

test("hello says whether the phone came over the tailnet, and gives Rouen's tailnet address (v1.9.72-t7, §4.7)", async () => {
  const P = fakePlayers();
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  let address = null;
  const call = api({ devices: D, zones: () => ({}), control: (z, op, done) => done(null),
    away: (req) => req.ip === "100.90.1.7", awayAddress: () => address });
  const body = { device_id: ID, name: "Pixel", quality: "opus" };
  const home = await call("POST", "/api/phone/hello", { body });
  assert.equal(home.body.away, false);
  assert.equal(home.body.away_address, null, "not on a tailnet: none");
  address = "http://100.90.1.2:3399";
  const routes = {};
  mountPhone({ get: (p, h) => { routes["GET " + p] = h; }, post: (p, h) => { routes["POST " + p] = h; } },
    { devices: D, zones: () => ({}), control: (z, op, done) => done(null), away: (req) => req.ip === "100.90.1.7", awayAddress: () => address });
  const away = await new Promise((resolve) => {
    routes["POST /api/phone/hello"]({ body, ip: "100.90.1.7" }, { status() { return this; }, json: resolve });
  });
  assert.equal(away.away, true);
  assert.equal(away.away_address, "http://100.90.1.2:3399");
  assert.equal(away.zone_name, "Rouen Pixel");
  D.stopAll();
});

test("hello gives the Core's SlimProto host and port, for the app's own player at home (§4.21, v1.9.72-t42)", async () => {
  const P = fakePlayers();
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  const body = { device_id: ID, name: "Pixel", quality: "opus" };
  const withHost = await api({ devices: D, zones: () => ({}), control: (z, op, done) => done(null), coreHost: () => "10.0.0.5" })("POST", "/api/phone/hello", { body });
  assert.equal(withHost.body.core_host, "10.0.0.5");
  assert.equal(withHost.body.slim_port, 3483);
  // No Core host known (not paired yet, or no dep): core_host is null, the port still named.
  const noHost = await api({ devices: D, zones: () => ({}), control: (z, op, done) => done(null), coreHost: () => null })("POST", "/api/phone/hello", { body });
  assert.equal(noHost.body.core_host, null);
  assert.equal(noHost.body.slim_port, 3483);
  const noDep = await api({ devices: D, zones: () => ({}), control: (z, op, done) => done(null) })("POST", "/api/phone/hello", { body });
  assert.equal(noDep.body.core_host, null, "no coreHost dep: null, not a crash");
  D.stopAll();
});

test("the phone's player's error rides with its report, cut to 200 characters (v1.9.72-t10)", async () => {
  const P = fakePlayers();
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  const call = api({ devices: D, zones: () => ({}), control: (z, op, done) => done(null) });
  await call("POST", "/api/phone/hello", { body: { device_id: ID, name: "Pixel", quality: "lossless" } });
  await call("POST", "/api/phone/state", { body: { device_id: ID, session: 2, position: 0, state: "stopped", error: "ERROR_CODE_DECODING_FAILED " + "x".repeat(300) } });
  const r = P.made[0].reports[0];
  assert.equal(r.state, "stopped");
  assert.equal(r.error.length, 200);
  assert.match(r.error, /^ERROR_CODE_DECODING_FAILED x+$/);
  D.stopAll();
});

test("what a phone's zone is hearing, for Now playing's badge: Opus 256kbps, or lossless with its depth and rate (v1.9.72-t11)", () => {
  const formats = { opus: null, lossless: null };
  const made = [];
  const D = createDevices({ host: () => "h", makePlayer: (o) => {
    const p = { o, running: true, zoneName: "Rouen " + o.name, start() {}, stop() {}, rename() {}, setQuality() {}, report() {}, session: () => null,
      info: () => ({ format: formats[o.quality] }) };
    made.push(p);
    return p;
  } });
  D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  D.hello({ device_id: ID.replace(/0/g, "1"), name: "Tab", quality: "lossless" });
  const zone = (name) => ({ display_name: "Living Room", outputs: [{ display_name: name }] });
  assert.equal(D.formatFor(zone("Rouen Pixel")), null, "no session open: no badge");
  formats.opus = { quality: "opus", rate: 48000, bits: null };
  formats.lossless = { quality: "lossless", rate: 96000, bits: 24 };
  assert.deepEqual(D.formatFor(zone("Rouen Pixel")), { kind: "opus", text: "256kbps" });
  assert.deepEqual(D.formatFor({ display_name: "Rouen Tab" }), { kind: "lossless", text: "Lossless · 24-bit/96 kHz" });
  formats.lossless = { quality: "lossless", rate: 44100, bits: 16 };
  assert.deepEqual(D.formatFor({ display_name: "Rouen Tab" }), { kind: "lossless", text: "Lossless · 16-bit/44.1 kHz" });
  assert.equal(D.formatFor(zone("Kitchen")), null, "not a phone's zone");
  assert.equal(D.formatFor(null), null);
  D.stopAll();
});

test("the audio route writes the phone's fetch into its trail: the session asked for, and how its sending ended (v1.9.72-t17)", async (t) => {
  // The owner's log of 2026-10-29: a session stalled after 12 s at home, and Rouen's side could not say whether the
  // session stopped growing or the phone stopped taking it.
  const P = fakePlayers();
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  t.after(() => D.stopAll());
  const call = api({ devices: D, zones: () => ({}), control: () => {} });
  await call("POST", "/api/phone/hello", { body: { device_id: ID, name: "Pixel", quality: "opus" } });
  await call("GET", "/api/phone/audio", { query: { device_id: ID, session: "1" } });
  assert.equal(P.made[0].notes.length, 2);
  assert.match(P.made[0].notes[0], /^the phone fetches session 1 \(opus\)$/);
  assert.match(P.made[0].notes[1], /^session 1 to the phone: 4 bytes in \d+ ms, all sent$/);
});

test("a pending home transfer keeps the phone zone past the presence timeout, then releases it",t=>{
  const P=fakePlayers();
  let now=0,sweep,pin=true;
  const D=createDevices({host:()=>"h",makePlayer:P.makePlayer,now:()=>now,
    timers:{setInterval:f=>{sweep=f;return 1;},clearInterval(){},setTimeout,clearTimeout}});
  t.after(()=>D.stopAll());
  D.keepWhile(id=>pin && id===ID);
  D.hello({device_id:ID,name:"Pixel",quality:"opus"});
  now=3600000;
  sweep();
  assert.equal(P.made[0].running,true);
  pin=false;
  sweep();
  assert.equal(P.made[0].running,false);
});

test("a renamed phone is identified from its raw source name and then its stable output ID", async (t) => {
  const P = fakePlayers();
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  t.after(() => D.stopAll());
  D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  P.made[0].info = () => ({ format: { quality: "opus" } });
  const output = { output_id: "out", zone_id: "z", display_name: "My phone",
    source_controls: [{ display_name: "Rouen Pixel" }] };
  const zones = { z: { zone_id: "z", display_name: "My phone", outputs: [output] } };
  const asked = [];
  const call = api({ devices: D, zones: () => zones, control: (z, op, done) => { asked.push([z, op]); done(null); } });
  const now = () => call("GET", "/api/phone/now", { query: { device_id: ID } });
  assert.equal((await now()).body.zone_id, "z");
  assert.equal(D.phoneName(zones.z, zones), "Rouen Pixel");
  assert.equal(D.formatFor(zones.z, zones).kind, "opus");
  assert.ok(D.containsPhone(zones.z));
  delete zones.z;
  zones.other = { zone_id: "other", display_name: "Rouen Pixel", outputs: [{ output_id: "speaker" }] };
  assert.equal((await now()).body.zone_id, null, "never follow a different output with the old name");
  zones.new = { zone_id: "new", display_name: "Changed again", outputs: [{ output_id: "out" }] };
  assert.equal((await now()).body.zone_id, "new");
  await call("POST", "/api/phone/control", { body: { device_id: ID, op: "next" } });
  assert.deepEqual(asked, [["new", "next"]]);
  zones.new.outputs.push({ output_id: "speaker2" });
  assert.equal((await now()).body.zone_id, null, "a group is not a private phone destination");
  assert.ok(D.containsPhone(zones.new));
});

test("duplicate source names cannot route a command by list order", () => {
  const phone = id => ({ zone_id: id, display_name: id, outputs: [{ output_id: id,
    source_controls: [{ display_name: "Rouen Pixel" }] }] });
  assert.equal(zoneNamed({ a: phone("a"), b: phone("b") }, "Rouen Pixel"), null);
});

test("phone media commands follow the displayed track on a renamed phone and never target a group", async (t) => {
  const D = createDevices({ host: () => "h", makePlayer: fakePlayers().makePlayer });
  t.after(() => D.stopAll());
  D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  const z = { zone_id: "z", display_name: "My phone", is_seek_allowed: true,
    outputs: [{ output_id: "out", source_controls: [{ display_name: "Rouen Pixel" }] }],
    now_playing: { length: 180, three_line: { line1: "Song" } },
    settings: { shuffle: false, loop: "disabled", auto_radio: true } };
  const sent = [];
  let refused = false;
  const call = api({ devices: D, zones: () => ({ z }), media: {
    settings: zone => zone.settings, applyAccepted: (zone, patch) => Object.assign(zone.settings, patch),
    transport: {
      seek(zone, how, seconds, done) { sent.push([zone, how, seconds]); done(refused); },
      change_settings(zone, patch, done) { sent.push([zone, patch]); done(refused); },
    },
  } });
  const read = async () => (await call("GET", "/api/phone/now", { query: { device_id: ID } })).body.controls;
  const { track, seekable } = await read();
  assert.equal(seekable, true);
  const send = async (op, value) => (await call("POST", "/api/phone/media", {
    body: { device_id: ID, zone_id: "speaker", track, op, value },
  })).code;
  z.now_playing.seek_position = 15;
  assert.equal(await send("seek", 64.8), 200);
  assert.equal(await send("seek", 192), 200);
  assert.equal(await send("shuffle", true), 200);
  assert.equal(await send("loop", "loop_one"), 200);
  assert.deepEqual(sent, [["z", "absolute", 65], ["z", "absolute", 179], ["z", { shuffle: true }], ["z", { loop: "loop_one" }]]);
  refused = true;
  assert.equal(await send("loop", "loop"), 502);
  assert.deepEqual(await read(), { track, seekable: true, shuffle: true, loop: "loop_one" });
  assert.equal(z.settings.auto_radio, true);
  for (const [op, value] of [["seek", -1], ["seek", "45"], ["seek", Infinity], ["loop", "next"], ["shuffle", 1], ["auto_radio", false]]) {
    assert.equal(await send(op, value), 400);
  }
  z.is_seek_allowed = false;
  assert.equal((await read()).seekable, false);
  assert.equal(await send("seek", 20), 409);
  z.is_seek_allowed = true;
  z.now_playing.three_line.line1 = "Another";
  assert.equal(await send("seek", 20), 409);
  z.now_playing.three_line.line1 = "Song";
  z.outputs.push({ output_id: "other" });
  assert.equal(await send("shuffle", false), 409);
  assert.equal(sent.length, 5);
});

test("Android can resume a growing phone stream without downloading the prefix or ending at today's file size", async () => {
  const session = { quality: "opus", bytes: 1000, finished: false, pipeTo(res, done, offset) {
    res.write(Buffer.from(String(offset)));
    res.end();
  } };
  const call = api({ devices: { session: () => session, note() {} } });
  const fetchAt = n => call("GET", "/api/phone/audio", { query: { device_id: ID, session: "1" },
    headers: { range: "bytes=" + n + "-", "user-agent": "RouenAndroid/test" } });
  const live = await fetchAt(900);
  assert.equal(live.code, 206);
  assert.equal(live.body, "900");
  assert.equal(live.headers["Content-Length"], undefined);
  assert.equal((await fetchAt(1000)).code, 206);
  assert.equal((await fetchAt(1001)).code, 416);
  session.finished = true;
  assert.equal((await fetchAt(900)).headers["Content-Range"], "bytes 900-999/1000");
  assert.equal((await fetchAt(1000)).code, 416);
});

test("hello keeps a fresh stream's zero for cached handoff only on its own session", t => {
  const P = fakePlayers();
  const devices = createDevices({host:()=>"h", makePlayer:P.makePlayer});
  t.after(()=>devices.stopAll());
  const hello = () => devices.hello({device_id:ID,name:"Pixel",quality:"opus"}).open;
  hello();
  const player = P.made[0];
  player.send({op:"open",session:1,play:true,url:"/audio?session=1"});
  player.info = () => ({session:1,device:{session:1,position:0}});
  assert.equal(hello().position, 0);
  player.send({op:"pause"});
  assert.equal(hello().position, 0);
  assert.equal(hello().play, false);
  player.info = () => ({session:1,device:{session:2,position:0}});
  assert.equal(Object.hasOwn(hello(), "position"), false);
  player.info = () => ({session:1,device:{session:1}});
  assert.equal(Object.hasOwn(hello(), "position"), false);
});

test("the same long session offers an indexed suffix only to capable phones", async t => {
  const P = fakePlayers();
  const devices = createDevices({host:()=>"h", makePlayer:P.makePlayer});
  t.after(()=>devices.stopAll());
  const call = api({devices,zones:()=>({})});
  const hello = startup => call("POST","/api/phone/hello",{body:{device_id:ID,name:"Pixel",quality:"opus",startup}});
  await hello(true);
  const player = P.made[0];
  player.send({op:"open",session:1,play:false,url:"/audio?session=1"});
  player.info = () => ({device:{session:1,position:65000}});
  player.session = () => ({rejoin:{near:()=>({ms:63000})}});
  const joined = (await hello(true)).body;
  assert.ok(joined.epoch);
  assert.equal(joined.open.url,"/audio?session=1&from=63000");
  assert.equal(joined.open.origin+joined.open.position,65000);
  assert.equal(joined.open.play,false);
  const old = (await hello(false)).body;
  assert.equal(old.open.position,65000);
  assert.equal(old.open.url,"/audio?session=1");
});

test("a late Next for the previous recording cannot skip the newly playing one", async t => {
  const D = createDevices({ host: () => "h", makePlayer: fakePlayers().makePlayer });
  t.after(() => D.stopAll());
  D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  const z = { zone_id: "z", display_name: "Rouen Pixel", now_playing: { queue_item_id: 1, three_line: { line1: "Song" } } };
  const asked = [];
  const call = api({ devices: D, zones: () => ({ z }), media: { settings: () => ({}) },
    control: (_, op, done) => { asked.push(op); done(null); } });
  const sample = await call("GET", "/api/phone/now", { query: { device_id: ID } });
  const body = { device_id: ID, op: "next", track: sample.body.controls.track };
  const skip = () => call("POST", "/api/phone/control", { body });
  assert.equal((await skip()).code, 200);
  z.now_playing.queue_item_id++;
  assert.equal((await skip()).body.changed, true);
  assert.deepEqual(asked, ["next"]);
});

test("a stranded poll can recover stop and open on a linked heartbeat, once per cursor", async t => {
  const P = fakePlayers();
  const D = createDevices({ host: () => "h", makePlayer: P.makePlayer });
  t.after(() => D.stopAll());
  const link_id = "b".repeat(32);
  D.hello({ device_id: ID, link_id, name: "Pixel", quality: "opus" });
  const call = api({ devices: D });
  const report = (after, link = link_id) => call("POST", "/api/phone/state", { body: {
    device_id: ID, link_id: link, session: 1, position: 1234, state: "playing", after
  } });
  P.made[0].send({ op: "stop" });
  P.made[0].send({ op: "open", session: 2, play: true });
  const missed = (await report(0)).body;
  const frame = (await call("POST", "/api/phone/state", { body: {
    device_id: ID, link_id, session: 1, position: 1234, state: "playing", after: 0, events: true
  } })).body;
  assert.equal(frame.ack, 2);
  assert.ok(frame.epoch);
  assert.deepEqual(frame.commands, missed.commands);
  assert.equal((await call("POST", "/api/phone/state", { body: {
    device_id: ID, link_id, session: 1, position: 1234, state: "playing", after: 2, events: true, epoch: "obsolete"
  } })).code, 409);
  assert.deepEqual(missed.commands.map(c => c.op), ["stop", "open"]);
  assert.equal(missed.seq, 2);
  assert.deepEqual((await report(2)).body, { ok: true });
  assert.deepEqual((await report(undefined)).body, { ok: true });
  assert.equal((await report(0, "d".repeat(32))).code, 410);
});

test("resuming a finished suffix uses its own end and rejects a range beyond it", async () => {
  const session = { bytes: 50000, finished: true, rejoin: { size(ms) { return ms === 25000 ? 6000 : null; } } };
  const call = api({ devices: { session: () => session, note() {} } });
  for (const byte of [6000, 6001]) {
    const reply = await call("GET", "/api/phone/audio", { query: { device_id: ID, session: "1", from: "25000" },
      headers: { range: "bytes=" + byte + "-", "user-agent": "RouenAndroid/test" } });
    assert.equal(reply.code, 416);
    assert.equal(reply.headers["Content-Range"], "bytes */6000");
  }
});

test("a core host change reaches an existing phone before it says hello again", t => {
  const players = fakePlayers();
  const devices = createDevices({ host: () => "first", makePlayer: players.makePlayer });
  t.after(() => devices.stopAll());
  devices.hello({ device_id: ID, name: "Phone", quality: "opus" });
  const seen = [];
  players.made[0].setHost = host => { seen.push(host); };
  for (const host of ["first", "", "second", "second"]) devices.syncHost(host);
  assert.deepEqual(seen, ["second"]);
});
