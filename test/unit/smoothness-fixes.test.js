"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createDevices } = require("../../lib/phone/devices");
const { createPhonePlayer } = require("../../lib/phone/player");
const { createStallRecovery } = require("../../lib/phone/stall");
const { createSession } = require("../../lib/phone/session");
const { createEventHub } = require("../../lib/routes/events");
const { createSearchEngine } = require("../../lib/search-cache");
const { mountSearchLibrary } = require("../../lib/routes/search-library");
const { mountSearchExternal } = require("../../lib/routes/search-external");
const { prepareAssetBundles, mountAssetBundle } = require("../../lib/asset-bundle");

const ID = "0123456789abcdef0123456789abcdef";

test("devices: 45s sweep clears stale d.open and Core IP changes update existing player host", (t) => {
  let clock = 0;
  let host = "192.168.1.10";
  const intervals = [];
  const timers = {
    setInterval: (f) => { intervals.push(f); return intervals.length; },
    clearInterval() {}, setTimeout, clearTimeout,
  };
  const connects = [];
  const connect = (opts) => {
    connects.push(opts.host);
    const s = new EventEmitter();
    s.destroyed = false;
    s.write = () => true;
    s.destroy = () => { if (!s.destroyed) { s.destroyed = true; s.emit("close"); } };
    return s;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-smooth-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const D = createDevices({
    host: () => host,
    now: () => clock,
    timers,
    makePlayer: (o, send) => createPhonePlayer({ dir, ffmpeg: () => "ffmpeg", send, connect, now: () => clock, timers }, o),
  });
  t.after(() => D.stopAll());

  D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  assert.deepEqual(connects, ["192.168.1.10"]);

  // Simulate Core IP change via DHCP; existing player must switch to new host.
  host = "192.168.1.99";
  D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  assert.equal(connects.includes("192.168.1.99"), false, "reconnects after timer/destroy");

  // Trigger 45s sweep (last registered interval: devices' sweeper) -> player stops and stale open descriptor must not replay.
  clock = 50000;
  intervals.at(-1)();
  const res = D.hello({ device_id: ID, name: "Pixel", quality: "opus" });
  assert.equal(res.open, null, "swept player never replays closed session");
  assert.equal(connects.at(-1), "192.168.1.99", "restarted player connects to updated Core host");
});

test("stall recovery: terminal stopped+error report triggers one guarded seek, then pauses on repeat", () => {
  let time = 1000;
  const actions = [];
  const song = { three_line: { line1: "Song" }, length: 180, seek_position: 40, queue_item_id: 9 };
  const zone = { zone_id: "phone", state: "playing", now_playing: song, is_seek_allowed: true };
  const observe = createStallRecovery({
    zone: () => zone,
    media: { settings: () => ({}), transport: { seek: (...a) => actions.push(a.slice(0, 3)) } },
    control: (id, op) => actions.push([id, op]),
  }, () => time, () => {});

  observe({ session: 1, position: 40000, buffered: 40000, state: "stopped", error: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED" });
  assert.deepEqual(actions, [["phone", "absolute", 37]]);

  observe({ session: 1, position: 37000, buffered: 37000, state: "stopped", error: "ERROR_CODE_DECODER_INIT_FAILED" });
  assert.deepEqual(actions, [["phone", "absolute", 37], ["phone", "pause"]]);
});

test("session: decoder error releases paused upstream stream via onDrain", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sess-drain-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let drains = 0;
  let calls = 0;
  const spawn = () => {
    calls++;
    const p = new EventEmitter();
    p.stdin = Object.assign(new EventEmitter(), { write: () => false, end() {} });
    p.stdout = Object.assign(new EventEmitter(), { pause() {}, resume() {} });
    p.kill = () => {};
    if (calls === 2) setImmediate(() => { p.stdin.emit("error", new Error("EPIPE")); p.emit("close", 1, null); });
    return p;
  };
  const sess = createSession({ ffmpeg: "ffmpeg", spawn }, { n: 1, quality: "opus", file: path.join(dir, "s1.ogg") });
  t.after(() => sess.close());
  sess.add(() => { drains++; });
  await new Promise((r) => { setTimeout(r, 30); });
  assert.ok(drains >= 1, "onDrain called when decoder errors/closes");
});

test("events hub: streams initial live revisions, pushes zone changes, and cleans up on close", async () => {
  let rev = { library: "1", plays: "0" };
  const hub = createEventHub({ revisions: () => rev });
  const routes = {};
  hub.mount({ get: (p, h) => { routes[p] = h; } });
  const chunks = [];
  const res = new EventEmitter();
  res.headers = {};
  res.set = (k, v) => { res.headers[k] = v; };
  res.write = (c) => { chunks.push(String(c)); return true; };
  res.end = () => { res.writableEnded = true; };
  res.flushHeaders = () => {};

  routes["/api/events"]({ socket: { setKeepAlive() {} } }, res);
  assert.equal(hub.size, 1);
  assert.match(chunks[0], /^event: live\ndata: \{"rev":\{"library":"1","plays":"0"\}\}\n\n$/);

  rev = { library: "1", plays: "1" };
  hub.pushZone("z1");
  await new Promise((r) => { setTimeout(r, 80); });
  assert.ok(chunks.some((c) => c.includes("event: zone") && c.includes('"z1"')));
  assert.ok(chunks.some((c) => c.includes("event: live") && c.includes('"plays":"1"')));

  res.emit("close");
  assert.equal(hub.size, 0);
  hub.close();
});

test("search-cache + search-library cold build + search-external ?only filter", async () => {
  let scoreCalls = 0;
  let rev = "1";
  const albums = [{ offset: 0, title: "Kind of Blue", subtitle: "Miles Davis", image_key: "k", nTitle: "kind of blue", nArtist: "miles davis", artistNames: [{ name: "Miles Davis", n: "miles davis" }] }];
  const engine = createSearchEngine({
    normalize: (s) => String(s || "").toLowerCase().trim(),
    scoreAlbum: (al, q) => { scoreCalls++; return al.nTitle.includes(q) ? 10 : 0; },
    withSource: (o) => o,
    getAlbums: () => albums,
    getAlbumRev: () => rev,
    getLabelsMap: () => new Map([["columbia", { display: "Columbia", albums: [1] }]]),
    getLabelsRev: () => "1",
  });

  assert.equal(engine.searchAlbums("kind", 10).length, 1);
  assert.equal(engine.searchAlbums("kind", 10).length, 1);
  assert.equal(scoreCalls, 1, "second identical query served from LRU cache");
  rev = "2";
  assert.equal(engine.searchAlbums("kind", 10).length, 1);
  assert.equal(scoreCalls, 2, "revision bump invalidates search cache");
  assert.equal(engine.searchArtists("miles")[0].name, "Miles Davis");
  assert.equal(engine.searchLabels("col")[0].display, "Columbia");

  // Cold search returns building progress without awaiting full build.
  let building = false;
  const routes = {};
  mountSearchLibrary({ get: (p, h) => { routes[p] = h; } }, {
    paired: () => true,
    index: () => ({ count: 0, building, progress: 0.42 }),
    ensure: () => { building = true; return new Promise(() => {}); },
    normalize: (s) => s.toLowerCase(),
    albums: () => [], labels: () => [], labelsOn: () => false, artists: () => [],
  });
  let body = null;
  await routes["/api/search"]({ query: { q: "miles" } }, { status: () => ({ json: (b) => { body = b; } }), json: (b) => { body = b; } });
  assert.equal(body.building, true);
  assert.equal(body.progress, 0.42);

  // External search ?only=streaming skips slow Pitchfork scrape.
  let pfAsked = 0, stAsked = 0;
  mountSearchExternal({ get: (p, h) => { routes[p] = h; } }, {
    pitchfork: () => ({ searchPitchforkReviews: async () => { pfAsked++; return [{ title: "PF" }]; } }),
    streaming: async () => { stAsked++; return [{ title: "ST" }]; },
  });
  await routes["/api/search/external"]({ query: { q: "miles", only: "streaming" } }, { json: (b) => { body = b; } });
  assert.equal(stAsked, 1);
  assert.equal(pfAsked, 0);
  assert.equal(body.streaming.length, 1);
  assert.deepEqual(body.pitchfork, []);
});

test("asset-bundle: collapses index.html into immutable CSS + mid/app JS bundles at root", () => {
  const pub = path.join(__dirname, "../../public");
  const prepared = prepareAssetBundles(pub);
  const urls = [...prepared.assets.keys()];
  assert.equal(urls.filter((u) => u.endsWith(".css")).length, 1);
  assert.equal(urls.filter((u) => u.endsWith(".js")).length, 2);
  const html = prepared.htmlBuf.toString("utf8");
  for (const u of urls) assert.ok(html.includes(u), "rewritten HTML references " + u);
  assert.ok(html.includes("<head>") && html.includes("<main>") && html.includes('id="mini-transport"'),
    "rewritten HTML preserves full document markup");
  assert.equal((html.match(/<script\b/g) || []).length, 2, "scripts collapsed into 2 bundles");

  let mw = null;
  mountAssetBundle({ use: (fn) => { mw = fn; } }, { publicDir: pub });
  const headers = {};
  let payload = null;
  mw({ method: "GET", path: urls[0], headers: { "accept-encoding": "gzip" } }, {
    set: (k, v) => { headers[k] = v; },
    send: (b) => { payload = b; },
  }, () => { throw new Error("should not call next for bundle"); });
  assert.match(headers["Cache-Control"], /immutable/);
  assert.equal(headers["Content-Encoding"], "gzip");
  assert.ok(Buffer.isBuffer(payload) && payload.length > 0);
});
