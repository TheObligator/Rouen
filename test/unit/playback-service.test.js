"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { gateway } = require("../../lib/playback/gateway");

test("an authenticated audio response outlives the entire app server, with no audio access on a failed login", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-"));
  const socket = path.join(dir, "app.sock");
  const id = "a".repeat(32);
  let audio;
  const entry = gateway(socket, (req, res) => {
    audio = res;
    res.write("first");
  });
  entry.listen(0, "127.0.0.1");
  await once(entry, "listening");
  const base = "http://127.0.0.1:" + entry.address().port;
  function backend(version) {
    return http.createServer((req, res) => {
      if (req.url === "/") return res.end(version);
      if (req.url === "/peer") return res.end(req.headers["x-forwarded-for"]);
      if (!req.headers.cookie) { res.writeHead(401); return res.end("login"); }
      res.writeHead(204, { "x-rouen-stream": "1" });
      res.end();
    }).listen(socket);
  }
  let app = backend("before");
  t.after(() => {
    entry.closeAllConnections();
    entry.close();
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = base + "/api/phone/audio?device_id=" + id + "&session=1";
  assert.equal((await fetch(url, { headers: { "x-rouen-stream": "1" } })).status, 401);
  assert.equal(audio, undefined);
  const stream = await fetch(url, { headers: { cookie: "session=test" } });
  const reader = stream.body.getReader();
  const chunk = async () => Buffer.from((await reader.read()).value).toString();
  assert.equal(await chunk(), "first");
  app.close();
  await once(app, "close");
  assert.equal((await fetch(url)).status, 503);
  audio.write("during");
  assert.equal(await chunk(), "during");
  app = backend("after");
  assert.equal(await (await fetch(base)).text(), "after");
  audio.end("last");
  assert.equal(await chunk(), "last");
  assert.equal((await reader.read()).done, true);
});

// The bare check suite has no runtime dependencies. Also run with Express in the server image.
const express = (() => { try { return require("express"); } catch (err) { if (err.code !== "MODULE_NOT_FOUND") throw err; return null; } })();
test("live phone stream, ownership, Tailscale and queue commands survive replacing the app", { skip: !express }, async t => {
  const { serve } = require("../../lib/playback/service");
  const { connectPlayer } = require("../../lib/playback/client");
  const { listenPrivate } = require("../../lib/playback/listen");
  const { mountPhone } = require("../../lib/phone/routes");
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "player-data-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const dir = path.join(data, "playback");
  const store = path.join(data, "sessions.json");
  const token = "e".repeat(64);
  const key = require("node:crypto").createHash("sha256").update(token).digest("hex");
  fs.writeFileSync(store, JSON.stringify({ [key]: Date.now() }));
  const valid = { cookie: "rouen_session=" + token };
  const id = "b".repeat(32), link = "c".repeat(32);
  const advisory = "Some peers are advertising routes but --accept-routes is false";
  const tailscale = { status: () => ({ enabled: true, online: true, serving: true, health: [advisory, "DNS failure"] }), address: () => "http://100.64.0.1:3399" };
  let push, audio, players = 0, position, clock;
  const song = { three_line: { line1: "A", line2: "B", line3: "C" }, seek_position: 12, length: 75 };
  const { socket, entry, devices } = serve({ dir, port: 0, express, tailscale, makePlayer(o, send) {
    players++;
    push = send;
    return { zoneName: "Rouen Test", running: true, start() {}, stop() {}, note() {},
      session: () => ({ quality: "opus", bytes: 7, pipeTo(res, done, offset) { audio = res; res.write("opening".slice(offset)); } }),
      info: () => ({ session: 1 }), playout: () => clock, canRecover: () => true, report: r => { position = r.position; } };
  } });
  await once(entry, "listening");
  const base = "http://127.0.0.1:" + entry.address().port;
  const actions = [];
  async function launch() {
    const app = express();
    app.set("trust proxy", "loopback");
    app.use(express.json());
    app.use((req, res, next) => {
      if (req.headers["x-test-exit"]) return req.socket.destroy();
      next();
    });
    app.use((req, res, next) => req.headers.cookie === "test=1" ? next() : res.sendStatus(401));
    const o = { idleMs: () => 70000, host: () => "127.0.0.1", zones: () => ({ phone: { display_name: "Rouen Test", zone_id: "phone", state:"paused",
        now_playing: song } }),
      control: (z, op, done) => { actions.push([z, op]); done(null); } };
    // The startup middleware must run before the worker routes it wraps.
    let client;
    const startup = require("../../lib/phone/start").startup({
      lookup:device=>client.devices.zoneFor(device,o.zones()), current:(device,owner)=>!client.devices.superseded(device,owner),
      preview:()=>null,play:()=>{},cancel:()=>{}
    });
    app.use(startup.middleware);
    client = connectPlayer(app, dir, o, true);
    mountPhone(app, { ...o, devices: client.devices });
    await client.tailscale.start();
    const server = listenPrivate(path.join(dir, "app.sock"), app);
    await once(server, "listening");
    return async () => { client.close(); server.close(); await once(server, "close"); };
  }
  let close = await launch();
  t.after(async () => {
    entry.closeAllConnections();
    entry.close();
    devices.stopAll();
    socket.close();
    if (close) await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function call(route, body, headers = {}) {
    return fetch(base + "/api/" + route, { method: body ? "POST" : "GET",
      headers: { cookie: "test=1", "content-type": "application/json", ...headers },
      body: body && JSON.stringify({ device_id: id, link_id: link, ...body }) });
  }
  assert.deepEqual((await (await call("tailscale")).json()).health, ["DNS failure"]);
  const maintenance = () => new Promise((resolve, reject) => {
    http.get({ socketPath: path.join(dir, "maintenance.sock"), path: "/idle" }, res => {
      let raw = "";
      res.on("data", part => { raw += part; });
      res.on("end", () => resolve(JSON.parse(raw)));
    }).on("error", reject);
  });
  assert.equal((await fetch(base + "/idle")).status, 401);
  assert.deepEqual(await maintenance(), { ready: true, idle: true });
  const android = { package_name: "app.rouen.android.player", version: "2.1.1-t48", version_code: 201001148 };
  const hello = await (await call("phone/hello", { name: "Test", quality: "opus", startup:true, android })).json();
  const report = async () => (await (await call("debug/phones")).json()).phones[0].android;
  const connected = await report();
  assert.ok(connected.reported_at > 0);
  assert.deepEqual(connected, { ...android, kind: "companion", reported_at: connected.reported_at });
  assert.deepEqual(await maintenance(), { ready: true, idle: false });
  assert.equal(hello.away_address, tailscale.address());
  assert.equal(hello.resume_play,true);
  assert.equal(hello.zone.zone_id,"phone");
  const match = {title:"A",artist:"B",album:"C",position:12000,image:""};
  assert.equal((await call("phone/resume-play",{...match,title:"Other"})).status,409);
  assert.equal((await call("phone/resume-play",match)).status,200);
  // The phone still needs the successor early for preloading, with a precise display deadline.
  clock = { end: 890738, available: 1332927, early: false };
  const progress = async at => (await call("phone/state", { session: 1, position: at, buffered: 903640, state: "playing" })).json();
  const sample = async () => (await call("phone/now?device_id=" + id + "&link_id=" + link)).json();
  assert.deepEqual((await progress(872738)).playout, clock);
  song.three_line.line1 = "Next";
  clock.early = true;
  await progress(877738);
  const upcoming = await sample();
  assert.equal(upcoming.title, "Next");
  assert.equal(upcoming.audible_end, 890738);
  assert.equal(upcoming.audible_session, 1);
  clock = null;
  await progress(890738);
  assert.equal((await sample()).audible_end, undefined);
  push({ op: "open", session: 1, play: true });
  const stream = await call("phone/audio?device_id=" + id + "&session=1");
  assert.equal(stream.status, 200);
  const commands = "phone/commands?device_id=" + id + "&after=1&link_id=" + link;
  let notify;
  const waiting = new Promise(resolve => { notify = resolve; });
  const pollPlayer = devices.poll;
  const crossing = call(commands.replace("after=1", "after=0"), null, { ...valid, "x-test-exit": "1" });
  assert.equal((await (await crossing).json()).seq, 1);
  devices.poll = (...args) => { notify(); return pollPlayer(...args); };
  const pending = call(commands);
  await waiting;
  await close();
  close = null;
  assert.equal((await fetch(base + "/api/health")).status, 200);
  audio.write("middle");
  push({ op: "volume", gain: 0.5 });
  assert.equal((await (await pending).json()).seq, 2);
  assert.equal((await call(commands)).status, 503);
  assert.equal((await call("debug/phones", null, valid)).status, 503);
  assert.equal((await call("phone/state", { session: 1, position: 123, state: "playing" }, valid)).status, 200);
  assert.equal(position, 123);
  assert.equal((await (await call(commands, null, valid)).json()).seq, 2);
  const first = audio;
  const next = await call("phone/audio?device_id=" + id + "&session=2", null,
    { ...valid, range: "bytes=4-", "user-agent": "RouenAndroid/test" });
  assert.equal(next.status, 206);
  audio.end("second");
  assert.equal(await next.text(), "ingsecond");
  audio = first;
  fs.writeFileSync(store, "{}");
  assert.equal((await call(commands, null, valid)).status, 503);
  close = await launch();
  assert.deepEqual(await report(), connected);
  const poll = await call("phone/commands?device_id=" + id + "&after=1&link_id=" + link);
  assert.deepEqual((await poll.json()).commands, [{ seq: 2, op: "volume", gain: 0.5 }]);
  assert.equal((await call("phone/state", { session: 1, position: 321, state: "playing" })).status, 200);
  assert.equal(position, 321);
  assert.equal((await call("phone/control", { op: "pause", link_id: "d".repeat(32) })).status, 410);
  assert.equal((await call("phone/control", { op: "pause" })).status, 200);
  assert.deepEqual(actions, [["phone", "play"],["phone", "pause"]]);
  assert.equal(players, 1);
  audio.end("end");
  assert.equal(await stream.text(), "openingmiddleend");
});
