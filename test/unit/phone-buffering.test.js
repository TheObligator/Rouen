"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPhonePlayer } = require("../../lib/phone/player");
const { createSession } = require("../../lib/phone/session");
const { createStallRecovery } = require("../../lib/phone/stall");
const { strm, createFakeCore } = require("../lib/fake-squeeze-core");
const { fakeSpawn } = require("../lib/fake-ffmpeg");

const ID = "0123456789abcdef0123456789abcdef";
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const req = (p, port) => strm({ format: "f", threshold: 1, port, request: "GET " + p + " HTTP/1.0\r\n\r\n" });

function flac(rate, bits, ms) {
  const h = Buffer.alloc(42);
  h.write("fLaC", 0, "latin1");
  h[4] = 0x80; h.writeUIntBE(34, 5, 3);
  const s = h.subarray(8);
  s[10] = rate >> 12; s[11] = (rate >> 4) & 0xff; s[12] = ((rate & 0x0f) << 4) | (1 << 1) | ((bits - 1) >> 4); s[13] = ((bits - 1) & 0x0f) << 4;
  return Buffer.concat([h, Buffer.alloc(384 * ms - 42, 1)]);
}

async function setup(t, bodies, quality = "opus", options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-buf-"));
  const sent = [];
  const core = await createFakeCore(bodies);
  const p = createPhonePlayer({
    dir, ffmpeg: () => "ffmpeg", spawn: fakeSpawn(), ...options,
    send: (c) => sent.push(c), version: "2.1.1-t33",
    connect: (o) => net.connect({ host: "127.0.0.1", port: o.port === 3483 ? core.port : o.port }),
  }, { deviceId: ID, name: "Pixel", quality, host: "127.0.0.1" });
  t.after(() => { p.stop(); core.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { core, p, sent, dir };
}

const count = (core, e) => core.events().filter((x) => x === e).length;

test("a broken upstream Roon stream or decoder failure never sends STMd/STMu and keeps recovery enabled", async (t) => {
  let clock = 100000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-buf-"));
  const sent = [];
  const core = await createFakeCore({});
  // Custom audio server that writes 15s of FLAC then resets the TCP socket once decoded (ECONNRESET → DSCO reason 2).
  /** @type {import("node:net").Socket | null} */
  let audioSock = null;
  const resetServer = net.createServer((c) => {
    audioSock = c;
    let head = "";
    c.on("data", (chunk) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      const body = flac(44100, 16, 15000);
      c.write(Buffer.concat([Buffer.from("HTTP/1.0 200 OK\r\nContent-Type: audio/L16\r\n\r\n", "latin1"), body]));
    });
    c.on("error", () => { /* expected reset */ });
  });
  await new Promise((r) => { resetServer.listen(0, "127.0.0.1", r); });
  const resetPort = /** @type {import("node:net").AddressInfo} */ (resetServer.address()).port;
  const p = createPhonePlayer({
    dir, ffmpeg: () => "ffmpeg", spawn: fakeSpawn(), send: (c) => sent.push(c), version: "2.1.1-t33", now: () => clock,
    connect: (o) => net.connect({ host: "127.0.0.1", port: o.port === 3483 ? core.port : o.port }),
  }, { deviceId: ID, name: "Pixel", quality: "opus", host: "127.0.0.1" });
  t.after(() => { p.stop(); core.close(); resetServer.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/broken", resetPort));
  while ((p.info().timeline[0]?.length || 0) < 15000) await sleep(10);
  audioSock?.resetAndDestroy();
  await core.waitFor(() => core.got.some((m) => m.op === "DSCO"));
  while (!p.info().timeline[0]?.done) await sleep(10);
  assert.equal(p.info().timeline[0].ok, false, "broken upstream stream must not be marked ok");

  // Phone plays up to 10s (5s left of truncated audio) and then buffers.
  p.report({ session: 1, state: "playing", position: 10000, buffered: 15000 });
  await core.waitFor(() => count(core, "STMs") === 1);
  p.report({ session: 1, state: "buffering", position: 14500, buffered: 14500 });
  await sleep(300);

  assert.equal(count(core, "STMd"), 0, "must not send STMd for a broken segment");
  assert.equal(count(core, "STMu"), 0, "must not send STMu for a broken segment");
  assert.equal(p.canRecover(1), true, "stall recovery must stay enabled for a broken segment");
});

test("stale playing reports never extrapolate past buffered audio to trigger STMu", async (t) => {
  let clock = 100000;
  const { core, p } = await setup(t, { "/song": flac(44100, 16, 20000) }, "opus", { now: () => clock });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/song", core.streamPort));
  await core.waitFor(() => core.got.some((m) => m.op === "DSCO"));
  while (!p.info().timeline[0]?.done) await sleep(10);

  // Phone only buffered up to 5s and then went silent (e.g., lost connectivity).
  p.report({ session: 1, state: "playing", position: 1000, buffered: 5000 });
  await core.waitFor(() => count(core, "STMs") === 1);

  // 15 seconds pass with no new report from the phone.
  clock += 15000;
  await sleep(350);

  assert.equal(count(core, "STMu"), 0, "stale phone must never extrapolate to early STMu");
  assert.equal(p.canRecover(1), true);
});

test("buffering with more than two seconds left does not trigger early STMu", async (t) => {
  let clock = 100000;
  const { core, p } = await setup(t, { "/song": flac(44100, 16, 20000) }, "opus", { now: () => clock });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/song", core.streamPort));
  await core.waitFor(() => core.got.some((m) => m.op === "DSCO"));
  while (!p.info().timeline[0]?.done) await sleep(10);

  p.report({ session: 1, state: "playing", position: 2000, buffered: 12000 });
  await core.waitFor(() => count(core, "STMs") === 1);
  // Phone stalls while buffering at 12s (8s left, within EARLY_MS).
  p.report({ session: 1, state: "buffering", position: 12000, buffered: 12000 });
  await sleep(350);

  assert.equal(count(core, "STMu"), 0, "buffering must not trigger early STMu");
  assert.equal(p.canRecover(1), true);
});

test("only a fresh buffering report at a played, clean tail requests a successor, once", async (t) => {
  let clock = 100000;
  const { core, p } = await setup(t, { "/song": flac(44100, 16, 20000) }, "opus", { now: () => clock });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/song", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.ok);
  const stall = position => p.report({ session: 1, state: "buffering", position, buffered: position });
  stall(18100);
  assert.ok(p.canRecover(1), "startup buffering is not playback");
  p.report({ session: 1, state: "playing", position: 1000 });
  stall(17999);
  assert.ok(p.canRecover(1));
  stall(18000);
  stall(18050);
  assert.equal(p.canRecover(1), false, "do not rewind during the transition");
  await core.waitFor(() => count(core, "STMu") === 1);
  clock += 7000;
  await sleep(300);
  assert.equal(p.session(1).ending, false, "a stale report cannot close the session");
  stall(18100);
  assert.ok(p.session(1).ending, "a final stalled tail can flush without a successor");
  assert.equal(count(core, "STMu"), 1);
});

test("15 seconds of lead accommodates delayed Core stops, then the new stream accepts a real stop", async (t) => {
  let clock = 100000;
  const { core, p, sent } = await setup(t, {
    "/a": flac(44100, 16, 20000), "/b": flac(44100, 16, 20000)
  }, "opus", { now: () => clock });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.ok);
  const play = position => p.report({ session: 1, state: "playing", position, buffered: 20000 });
  play(4999);
  assert.ok(p.canRecover(1));
  play(5000);
  assert.equal(p.canRecover(1), false);
  await core.waitFor(() => count(core, "STMu") === 1);
  clock += 4500;
  core.send("strm", strm({ cmd: "q" }));
  core.send("strm", req("/b", core.streamPort));
  await core.waitFor(() => p.info().timeline[1]?.ok);
  assert.equal(sent.filter(c => c.op === "open").length, 1);
  core.send("strm", strm({ cmd: "q" }));
  await core.waitFor(() => count(core, "STMf") === 2);
  assert.equal(sent.at(-1).op, "stop");
});

test("outside the initial burst only two transition stops are protected for six seconds", async (t) => {
  let clock = 100000;
  const { core, p, sent } = await setup(t, { "/a": flac(44100, 16, 20000) }, "opus", { now: () => clock });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  for (const session of [1, 2]) {
    core.send("strm", req("/a", core.streamPort));
    await core.waitFor(() => p.info().session === session && p.info().timeline[0]?.ok);
    p.report({ session, state: "playing", position: 6000 });
    await core.waitFor(() => count(core, "STMu") === session);
    if (session === 1) {
      core.send("strm", strm({ cmd: "q" }));
      core.send("strm", strm({ cmd: "q" }));
      await core.waitFor(() => count(core, "STMf") === 2);
      assert.equal(p.info().session, session);
      clock += 1250;
    } else clock += 6000;
    core.send("strm", strm({ cmd: "q" }));
    await core.waitFor(() => count(core, "STMf") === session + 2);
    assert.equal(sent.at(-1).op, "stop");
    assert.equal(p.info().session, null);
  }
});

test("the encoder stays open for a late same-format successor with a second still to play", async (t) => {
  let clock = 100000;
  const { core, p } = await setup(t, { "/a": flac(44100, 16, 20000) }, "opus", { now: () => clock });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.ok);
  p.report({ session: 1, state: "playing", position: 10000 });
  clock += 9000;
  p.report({ session: 1, state: "playing", position: 19000 });
  assert.equal(p.session(1).ending, false);
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().timeline[1]?.ok);
  assert.equal(p.info().pending, null);
});

test("premature ended report while segment is still decoding never sends STMu", async (t) => {
  const { core, p } = await setup(t, { "/live": { data: flac(44100, 16, 5000), hold: true } });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/live", core.streamPort));
  while (!p.info().timeline[0]) await sleep(10);

  p.report({ session: 1, state: "playing", position: 1000, buffered: 4000 });
  await core.waitFor(() => count(core, "STMs") === 1);
  p.report({ session: 1, state: "ended", position: 1000 });
  await sleep(300);

  assert.equal(count(core, "STMu"), 0, "premature ended must not skip the track");
});

test("unexpected encoder exit destroys active HTTP readers instead of sending clean EOF", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-enc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const s = createSession({ ffmpeg: "ffmpeg", spawn: fakeSpawn(seen) }, { n: 1, quality: "opus", file: path.join(dir, "s1.ogg") });
  const a = s.add(() => {});
  let ended = false, destroyed = false;
  const handlers = {};
  const res = {
    write() { return true; },
    end() { ended = true; },
    destroy() { destroyed = true; },
    once() {},
    on(ev, f) { handlers[ev] = f; },
  };
  s.pipeTo(res);
  a.feed(Buffer.from("audio-bytes"));
  await sleep(30);
  // Encoder crashes with exit code 1 before session.end() was ever called.
  seen[0].child.emit("close", 1);
  await sleep(50);

  assert.equal(s.finished, false, "crashed encoder must not mark session finished");
  assert.equal(destroyed, true, "crashed encoder must destroy reader instead of clean EOF");
  assert.equal(ended, false, "crashed encoder must not send clean EOF");
  s.close();
});

test("lossless format change preloads the pending session and promotes it seamlessly when reported", async (t) => {
  const { core, p, sent } = await setup(t, { "/cd": flac(44100, 16, 2000), "/hi": flac(96000, 24, 5000) }, "lossless");
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/cd", core.streamPort));
  await core.waitFor(() => core.got.some((m) => m.op === "DSCO"));
  p.report({ session: 1, state: "playing", position: 0, buffered: 2000 });
  core.send("strm", req("/hi", core.streamPort));
  await core.waitFor(() => core.got.filter((m) => m.op === "DSCO").length === 2);

  const preload = sent.find((c) => c.op === "preload");
  assert.deepEqual(preload, { op: "preload", session: 2, url: "/api/phone/audio?device_id=" + ID + "&session=2" });
  assert.equal(sent.filter((c) => c.op === "open").length, 1, "does not interrupt current session with open");

  // Phone transitions seamlessly to the preloaded session and starts reporting session 2.
  p.report({ session: 2, state: "playing", position: 50, buffered: 4000 });
  await core.waitFor(() => count(core, "STMs") === 2);
  assert.equal(p.info().session, 2);
  assert.equal(p.info().pending, null);
  assert.equal(sent.filter((c) => c.op === "open").length, 1, "seamless promotion needs no open command");
});

test("slow trickle buffering without real reserve growth still triggers stall recovery", () => {
  let time = 0;
  const actions = [];
  const song = { three_line: { line1: "Song" }, length: 120, seek_position: 20, queue_item_id: 5 };
  const zone = { zone_id: "phone", state: "playing", now_playing: song, is_seek_allowed: true };
  const observe = createStallRecovery({
    zone: () => zone,
    media: { settings: () => ({}), transport: { seek: (...args) => actions.push(args.slice(0, 3)) } },
    control: (id, op) => actions.push([id, op]),
  }, () => time, () => {});

  // Tiny 100ms trickle every 2s for 12s (total 600ms < 1000ms) never lets playback resume.
  for (let i = 0; i <= 6; i++) {
    time = i * 2000;
    observe({ session: 1, position: 50000, buffered: 50000 + i * 100, state: "buffering" });
  }
  assert.deepEqual(actions, [["phone", "absolute", 17]]);
});

test("a third stop at 707 ms during advance keeps the next recording on the existing stream", async t => {
  let clock = 100000;
  const { core, p, sent } = await setup(t, {
    "/a": flac(44100, 16, 20000), "/b": flac(44100, 16, 20000)
  }, "opus", { now: () => clock });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.ok);
  p.report({ session: 1, state: "playing", position: 5200, buffered: 20000 });
  await core.waitFor(() => count(core, "STMu") === 1);
  for (const [index, delay] of [100, 300, 307].entries()) {
    clock += delay;
    core.send("strm", strm({ cmd: "q" }));
    await core.waitFor(() => count(core, "STMf") === index + 1);
  }
  assert.equal(p.info().session, 1);
  core.send("strm", req("/b", core.streamPort));
  await core.waitFor(() => p.info().timeline[1]?.ok);
  assert.deepEqual(sent.map(c => c.op), ["open"]);
  core.send("strm", strm({ cmd: "q" }));
  await core.waitFor(() => sent.at(-1).op === "stop");
});
