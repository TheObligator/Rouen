"use strict";
// v1.9.72-t5: a phone's Roon zone (lib/phone/player.js; dev/design/android-app.md §4.9), against a fake Core
// (test/lib/fake-squeeze-core.js) with an ffmpeg that passes sound through (test/lib/fake-ffmpeg.js): what Roon sends
// becomes the phone's commands, and where the phone is becomes what Roon is told — the probe's findings (§4.1) kept.
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const fragment = require("../../lib/phone/fragment");
const { createPhonePlayer, zoneName, macOf } = require("../../lib/phone/player");
const { strm, flac, createFakeCore } = require("../lib/fake-squeeze-core");
const { fakeSpawn } = require("../lib/fake-ffmpeg");

const ID = "0123456789abcdef0123456789abcdef";
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

function setup(t, bodies, quality = "opus", options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-"));
  const sent = [];
  return createFakeCore(bodies).then((core) => {
    const p = createPhonePlayer({ dir, ffmpeg: () => "ffmpeg", spawn: fakeSpawn(), ...options, send: (c) => sent.push(c), version: "1.9.72-t5",
      connect: (o) => net.connect({ host: "127.0.0.1", port: o.port === 3483 ? core.port : o.port }) },
    { deviceId: ID, name: "Pixel, 8", quality, host: "127.0.0.1" });
    t.after(() => { p.stop(); core.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    return { core, p, sent, dir };
  });
}
const events = (core) => core.events();
const count = (core, e) => events(core).filter((x) => x === e).length;
const stmts = (core, e) => core.got.filter((m) => m.event === e);
const req = (p, port) => strm({ format: "f", threshold: 1, port, request: "GET " + p + " HTTP/1.0\r\n\r\n" });

test("the zone: Roon's name from the ModelName, the MAC from the device id, FLAC only", async (t) => {
  const { core, p } = await setup(t, {});
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  const helo = core.got.find((m) => m.op === "HELO").payload;
  assert.deepEqual(helo.subarray(2, 8), macOf(ID));
  assert.match(helo.toString("latin1", 36), /ModelName=Rouen Pixel 8,MaxSampleRate=192000,flc$/);
  assert.equal(zoneName("Pixel, 8"), "Rouen Pixel 8");
  assert.equal(p.zoneName, "Rouen Pixel 8");
});

test("a stream opens a session on the phone; the phone's place is Roon's: STMs, STMd, the early STMu with elapsed 0, Roon's stops ignored, the next stream joining the same session, and pause, play, volume and stop passed on", async (t) => {
  // The second stream is long enough (20 s) that, inside it, the phone is not yet near its own early STMu.
  const { core, p, sent } = await setup(t, { "/a": flac(44100, 16, 2000), "/b": flac(44100, 16, 20000) });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => core.got.some((m) => m.op === "DSCO"));
  assert.deepEqual(sent[0], { op: "open", session: 1, url: "/api/phone/audio?device_id=" + ID + "&session=1", play: true });
  assert.equal(count(core, "STMs"), 0, "not until the phone plays");
  p.report({ session: 1, position: 0, state: "playing" });
  await core.waitFor(() => count(core, "STMs") === 1, 2000, "STMs");
  // Wait for the first stream to be decoded (the timeline knows its 2000 ms).
  const start = Date.now();
  while (!(p.info().timeline[0] || {}).done) { if (Date.now() - start > 2000) throw new Error("not decoded"); await sleep(10); }
  assert.equal(Math.round(p.info().timeline[0].length), 2000);
  // 1500 ms in: 500 left, under the lead and the early mark at once.
  p.report({ session: 1, position: 1500, state: "playing" });
  await core.waitFor(() => count(core, "STMd") === 1 && count(core, "STMu") === 1, 2000, "STMd and the early STMu");
  assert.equal(p.playout(1).end, 2000);
  assert.equal(p.playout(1).bytes, p.session(1).bytes);
  assert.equal(p.playout(1).failed, false);
  assert.equal(p.playout(1).segment, 0);
  assert.equal(p.playout(1).early, true);
  assert.equal(p.playout(42), null);
  core.send("strm", strm({ cmd: "t", gain: 7 }));
  await core.waitFor(() => stmts(core, "STMt").some((m) => m.payload.readUInt32BE(47) === 7));
  assert.equal(stmts(core, "STMt").find((m) => m.payload.readUInt32BE(47) === 7).payload.readUInt32BE(43), 0, "elapsed 0 after the early STMu");
  // Roon's way to its next stream: stop, stop, start. The stops are not obeyed; the stream joins session 1.
  core.send("strm", strm({ cmd: "q" }));
  core.send("strm", strm({ cmd: "q" }));
  core.send("strm", req("/b", core.streamPort));
  await core.waitFor(() => core.got.filter((m) => m.op === "DSCO").length === 2);
  assert.equal(sent.filter((c) => c.op === "stop").length, 0);
  assert.equal(sent.filter((c) => c.op === "open").length, 1, "no new session: the same one goes on");
  while (p.info().timeline.length < 2 || !p.info().timeline[1].done) await sleep(10);
  assert.deepEqual(p.info().timeline.map((r) => Math.round(r.length)), [2000, 20000]);
  assert.equal(p.playout(1).available, 22000);
  // The phone crosses into the second stream: STMs, and elapsed counts from its start.
  p.report({ session: 1, position: 2300, state: "playing" });
  await core.waitFor(() => count(core, "STMs") === 2, 2000, "the second STMs");
  core.send("strm", strm({ cmd: "t", gain: 8 }));
  await core.waitFor(() => stmts(core, "STMt").some((m) => m.payload.readUInt32BE(47) === 8));
  const el = stmts(core, "STMt").find((m) => m.payload.readUInt32BE(47) === 8).payload.readUInt32BE(43);
  assert.ok(el >= 300 && el < 600, "elapsed in the second stream: " + el);
  // Pause, play and volume go to the phone.
  core.send("strm", strm({ cmd: "p" }));
  core.send("strm", strm({ cmd: "u" }));
  const g = Buffer.alloc(18); g.writeUInt32BE(0x8000, 10); g.writeUInt32BE(0x8000, 14);
  core.send("audg", g);
  await sleep(100);
  assert.deepEqual(sent.slice(1).map((c) => c.op), ["pause", "play", "volume"]);
  assert.equal(sent[3].gain, 0.5);
  // A stop past the early window is a stop.
  await sleep(3000);
  core.send("strm", strm({ cmd: "q" }));
  await core.waitFor(() => count(core, "STMf") === 3);
  assert.deepEqual(sent[sent.length - 1], { op: "stop" });
  assert.equal(p.info().session, null);
});

test("the phone ran out with no early STMu said: the real STMu; a session ended by Roon's stop is no longer kept for a new one", async (t) => {
  const { core, p, sent } = await setup(t, { "/a": flac(44100, 16, 50000) });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => core.got.some((m) => m.op === "DSCO"));
  // DSCO marks the input ending. Make the decoder finish before the report too,
  // so report() and its synchronous tick both see a complete segment.
  await core.waitFor(() => p.info().timeline[0]?.ok);
  p.report({ session: 1, position: 0, state: "playing" });
  p.report({ session: 1, position: 49990, state: "ended" });
  p.report({ session: 1, position: 49990, state: "ended" });
  core.send("strm", strm({ cmd: "q" }));
  await core.waitFor(() => count(core, "STMf") === 1);
  assert.equal(count(core, "STMu"), 1);
  assert.equal(sent[0].op, "open");
  assert.equal(sent.at(-1).op, "stop");
  assert.equal(p.info().session, null);
});

test("lossless: a new rate waits for the phone to finish the old session, then opens the next", async (t) => {
  const { core, p, sent } = await setup(t, { "/cd": flac(44100, 16, 1000), "/hi": flac(96000, 24, 1000) }, "lossless");
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/cd", core.streamPort));
  await core.waitFor(() => core.got.some((m) => m.op === "DSCO"));
  p.report({ session: 1, position: 0, state: "playing" });
  core.send("strm", req("/hi", core.streamPort));
  await core.waitFor(() => core.got.filter((m) => m.op === "DSCO").length === 2);
  assert.equal(sent.filter((c) => c.op === "open").length, 1, "not yet: the phone still plays session 1");
  assert.equal(p.info().pending, 2);
  p.report({ session: 1, position: 1000, state: "ended" });
  assert.deepEqual(sent[sent.length - 1], { op: "open", session: 2, url: "/api/phone/audio?device_id=" + ID + "&session=2", play: true });
  assert.equal(p.session(2).quality, "lossless");
  assert.equal(p.session(2).rate, 96000);
});

test("the trail: Roon's strm, the session opened on the phone, what Roon is told, and the phone's error (v1.9.72-t10)", async (t) => {
  const { core, p, sent } = await setup(t, { "/a": flac(44100, 16, 2000) }, "lossless");
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => sent.some((c) => c.op === "open"));
  p.report({ session: 1, position: 0, state: "playing" });
  await core.waitFor(() => core.got.some((m) => m.event === "STMs"));
  p.report({ session: 1, position: 1200, state: "stopped", error: "ERROR_CODE_DECODING_FAILED" });
  const trail = p.info().trail.join("\n");
  for (const want of [/Roon: strm start \(autostart/, /Roon's stream 44100 Hz\/16 bit → session 1, segment 0 \(lossless\)/,
    /phone told to open session 1, playing/, /phone: playing in session 1 at 0 ms/, /told Roon STMs/,
    /phone: stopped in session 1 at 1200 ms — ERROR_CODE_DECODING_FAILED/]) assert.match(trail, want);
  assert.match(p.info().trail[0], /^\d\d:\d\d:\d\d\.\d{3} /, "each line begins with its time");
});

test("the trail reaches back further, its last 400 lines; a phone buffering says how much of its session Rouen had made (v1.9.72-t17)", async (t) => {
  // The owner's log of 2026-10-29: a stutter at 22:16 and a stall at 22:18, saved at 22:23 — the trail's last 80 lines
  // began at 22:19:55, and the phone's "buffering" did not say whether Rouen had more to give it.
  const { core, p, sent } = await setup(t, { "/a": flac(44100, 16, 2000) });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => sent.some((c) => c.op === "open"));
  p.report({ session: 1, position: 0, state: "playing" });
  p.report({ session: 1, position: 500, state: "buffering" });
  assert.match(p.info().trail.join("\n"), /phone: buffering in session 1 at 500 ms — Rouen had made \d+ KB of it, (still making it|all of it|stopped making it)/);
  for (let i = 0; i < 500; i++) p.note("line " + i);
  const trail = p.info().trail;
  assert.equal(trail.length, 400);
  assert.match(trail[399], / line 499$/);
  assert.match(trail[0], / line 100$/);
});

test("the trail says how fast Roon's sound came: a stream slower than it plays, once, and a short one, and why it ended (v2.0.1-t1)", async (t) => {
  // The owner's stutter log (2026-11-03, Bluetooth earbuds, local and Qobuz): sessions of 458 KB in 14 s and of 23 KB,
  // all sent. Which of Roon, the network and the phone a gap came from is read from these lines.
  let clock = 1_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-"));
  const sent = [];
  const core = await createFakeCore({ "/slow": { data: flac(44100, 16, 2000), hold: true }, "/short": flac(44100, 16, 2000) });
  const p = createPhonePlayer({ dir, ffmpeg: () => "ffmpeg", spawn: fakeSpawn(), send: (c) => sent.push(c), version: "2.0.1-t1", now: () => clock,
    connect: (o) => net.connect({ host: "127.0.0.1", port: o.port === 3483 ? core.port : o.port }) },
  { deviceId: ID, name: "Pixel", quality: "opus", host: "127.0.0.1" });
  t.after(() => { p.stop(); core.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  core.send("strm", req("/slow", core.streamPort));
  await core.waitFor(() => p.info().timeline.length === 1 && p.info().timeline[0].length === 2000);
  p.report({ session: 1, position: 500, state: "paused" });
  clock += 12000;
  await sleep(600);
  clock += 5000;
  await sleep(600);
  const slow = p.info().trail.filter((l) => /slower than it plays/.test(l));
  assert.equal(slow.length, 1, "said once for the stream");
  assert.match(slow[0], /Roon's stream for segment 0 of session 1 is coming slower than it plays: 2\.0 s of sound in 12\.\d s; the phone has 1\.5 s of what was made left to play$/);

  core.send("strm", strm({ cmd: "q" }));
  await core.waitFor(() => sent.some((c) => c.op === "stop"));
  core.send("strm", req("/short", core.streamPort));
  await core.waitFor(() => p.info().trail.some((l) => /segment 0 of session 2: /.test(l)));
  assert.match(p.info().trail.join("\n"), /segment 0 of session 2: 2\.0 s of sound, in 0\.0 s from its turn — short: Roon ended it early, or it was empty/);
  assert.doesNotMatch(p.info().trail.join("\n"), /segment 0 of session 1: /, "a session Roon stopped says nothing of its sound");
});

test("a 102-byte resume decoding to zero samples recovers without announcing a track ending", async t => {
  let clock = 100000;
  const actions = [];
  const pass = fakeSpawn();
  const spawn = (bin, args) => {
    const child = pass(bin, args);
    if (args.includes("flac")) {
      child.stdin.unpipe();
      child.stdin.resume();
      child.stdin.on("end", () => child.stdout.end());
    }
    return child;
  };
  const recovery = {
    zone: () => ({ zone_id: "phone", state: "playing", is_seek_allowed: true,
      now_playing: { queue_item_id: 41, length: 700, seek_position: 306.119, three_line: { line1: "Track" } } }),
    media: { settings: () => ({}), transport: { seek: (...args) => actions.push(args.slice(0, 3)) } },
    control: (id, op) => actions.push([id, op]),
  };
  const { core, p } = await setup(t, { "/empty": flac(44100, 16, 1).subarray(0, 102) }, "opus",
    { now: () => clock, recovery, spawn });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/empty", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.done);
  const report = { session: 1, state: "buffering", position: 0, buffered: 0 };
  p.report(report);
  clock += 1000;
  p.report(report);
  assert.deepEqual(actions, [["phone", "absolute", 305]]);
  p.report({ ...report, state: "ended" });
  core.send("strm", strm({ cmd: "t", gain: 99 }));
  await core.waitFor(() => stmts(core, "STMt").some(m => m.payload.readUInt32BE(47) === 99));
  assert.equal(count(core, "STMd"), 0);
  assert.equal(count(core, "STMu"), 0);
});

test("a stuck phone stream retries the same song once, even across a new stream, then pauses", async (t) => {
  let clock = 100000;
  const zone = { zone_id: "phone", state: "playing", is_seek_allowed: true,
    now_playing: { queue_item_id: 41, length: 363, seek_position: 333, three_line: { line1: "Track" } } };
  const actions = [];
  const recovery = {
    zone: () => zone, control: (id, op, done) => { actions.push([id, op]); done(null); },
    media: { settings: () => ({}), transport: { seek: (id, how, seconds, done) => { actions.push([id, how, seconds]); done(null); } } },
  };
  // The Core sends just enough to identify FLAC and never finishes the response.
  const pass = fakeSpawn();
  const spawn = (bin, args) => {
    const child = pass(bin, args);
    if (args.includes("flac")) child.stdin.unpipe();
    return child;
  };
  const { core, p, sent } = await setup(t, { "/stuck": { data: flac(44100, 16, 1), hold: true } }, "opus",
    { now: () => clock, recovery, spawn });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  const report = (session) => p.report({ session, state: "buffering", position: 0, buffered: 0 });
  for (const session of [1, 2]) {
    core.send("strm", strm({ cmd: "q" }));
    core.send("strm", req("/stuck", core.streamPort));
    await core.waitFor(() => sent.some(c => c.op === "open" && c.session === session));
    report(session);
    clock += 9000;
    report(session);
    assert.equal(actions.length, session - 1);
    clock += 2000;
    report(session);
    assert.equal(p.session(session).bytes, 0);
    assert.equal(actions.length, session);
  }
  assert.deepEqual(actions, [["phone", "absolute", 330], ["phone", "pause"]]);
  clock += 30000;
  report(2);
  assert.equal(actions.length, 2);
});

test("a finished segment flushes its last audio when the Core sends stops without a successor", async (t) => {
  let clock = 100000;
  const { core, p, sent } = await setup(t, { "/a": flac(44100, 16, 2000) }, "opus", { now: () => clock });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.done);
  p.report({ session: 1, state: "playing", position: 100 });
  await core.waitFor(() => count(core, "STMu") === 1);
  core.send("strm", strm({ cmd: "q" }));
  await core.waitFor(() => count(core, "STMf") === 1);
  clock += 5000;
  p.report({ session: 1, state: "buffering", position: 1800 });
  await core.waitFor(() => p.session(1).finished, 1800, "encoder flush");
  assert.equal(p.session(1).bytes, 2000 * 384);
  assert.equal(sent.filter(c => c.op === "stop").length, 0);
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().pending === 2);
  p.report({ session: 1, state: "ended", position: 2000 });
  assert.equal(sent.at(-1).session, 2);
  assert.equal(count(core, "STMu"), 1);
});

test("a clean 7.55s fragment of a 116s song cannot advance the queue", async t => {
  const { core, p } = await setup(t, { "/a": flac(44100, 16, 7550) });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.done);
  p.report({ session: 1, position: 0, state: "playing", coreRemaining: 116000 });
  await core.waitFor(() => count(core, "STMs") === 1);
  p.report({ session: 1, position: 7500, state: "buffering", coreRemaining: 108500 });
  p.report({ session: 1, position: 7550, state: "ended" });
  await sleep(300);
  assert.equal(count(core, "STMu"), 0);
  assert.equal(p.playout(1).end, null);
  assert.equal(p.canRecover(1), true);
});

test("a truncated start preloads once across a seek and trims the repeated 550 ms", async t => {
  const seeks = [];
  const zone = { zone_id: "z", state: "playing", is_seek_allowed: true,
    now_playing: { length: 116, seek_position: 0, three_line: { line1: "Song" } } };
  const recovery = { zone: () => zone, media: { settings: () => ({}),
    transport: { seek: (...args) => seeks.push(args.slice(0, 3)) } } };
  const { core, p, sent } = await setup(t, { "/a": flac(44100, 16, 7550),
    "/b": flac(44100, 16, 20000) }, "opus", { recovery });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.done);
  const report = { session: 1, position: 100, buffered: 7300, state: "playing", coreRemaining: 116000 };
  p.report(report);
  p.report(report);
  assert.deepEqual(seeks, [["z", "absolute", 7]]);
  core.send("strm", strm({ cmd: "q" }));
  core.send("strm", strm({ cmd: "q" }));
  core.send("strm", req("/b", core.streamPort));
  await core.waitFor(() => p.session(2)?.timeline()[0]?.done);
  assert.equal(p.session(2).timeline()[0].length, 19450);
  assert.deepEqual(sent.map(c => c.op), ["open", "preload"]);
  assert.equal(p.info().session, 1);
  p.report({ ...report, session: 2, coreRemaining: 109000 });
  assert.equal(p.info().session, 2);
  assert.equal(count(core, "STMu"), 0);
});

test("a first stream that ends after 15 s of a longer song never tells Roon the song is over (2026-12-29)", async t => {
  const { core, p } = await setup(t, { "/a": flac(44100, 16, 15550) });
  p.start();
  await core.waitFor(() => core.got.some(m => m.op === "HELO"));
  core.send("strm", req("/a", core.streamPort));
  await core.waitFor(() => p.info().timeline[0]?.done);
  // Roon shows no position yet, so nothing says how much is still to come.
  p.report({ session: 1, position: 0, buffered: 15550, state: "playing", coreRemaining: 0 });
  p.report({ session: 1, position: 760, buffered: 15550, state: "playing", coreRemaining: 0 });
  await sleep(300);
  assert.equal(count(core, "STMu"), 0, "too early to say");
  p.report({ session: 1, position: 1800, buffered: 15550, state: "playing", coreRemaining: 260000 });
  p.report({ session: 1, position: 14000, buffered: 15550, state: "playing", coreRemaining: 248000 });
  await sleep(300);
  assert.equal(count(core, "STMu"), 0);
  assert.equal(p.playout(1).truncated, true);
});

test("a short song still moves on, whether Roon says what is left, never does, or first told of the song before it", async t => {
  for (const left of [[13750, 13000], [undefined, undefined], [0, 0], [200000, 13000]]) {
    const { core, p } = await setup(t, { "/a": flac(44100, 16, 15550) });
    p.start();
    await core.waitFor(() => core.got.some(m => m.op === "HELO"));
    core.send("strm", req("/a", core.streamPort));
    await core.waitFor(() => p.info().timeline[0]?.done);
    p.report({ session: 1, position: 1800, buffered: 15550, state: "playing", coreRemaining: left[0] });
    p.report({ session: 1, position: 11000, buffered: 15550, state: "playing", coreRemaining: left[1] });
    await core.waitFor(() => count(core, "STMu") === 1, 2000, "STMu with " + left);
    p.stop();
  }
});

test("a cut-off first stream stays held while the song's remaining time runs down with it", async t => {
  // [held, left at the start, position reported]: what is left shrinks as the stream plays, and so does the stream.
  for (const [held, left, at] of [[15550, 40000, 12000], [9000, 30000, 7500], [40000, 90000, 38000]]) {
    const { core, p } = await setup(t, { "/a": flac(44100, 16, held) });
    p.start();
    await core.waitFor(() => core.got.some(m => m.op === "HELO"));
    core.send("strm", req("/a", core.streamPort));
    await core.waitFor(() => p.info().timeline[0]?.done);
    p.report({ session: 1, position: 500, buffered: held, state: "playing", coreRemaining: left - 500 });
    p.report({ session: 1, position: at, buffered: held, state: "playing", coreRemaining: left - at });
    await sleep(300);
    assert.equal(count(core, "STMu"), 0, held + " ms held of " + left);
    p.stop();
  }
});

test("what Roon said of the song before is not held against a short song it then says nothing of, nor one a repair failed on", async t => {
  const quiet = { remaining: 0 }, sess = { n: 1, meta: [quiet], timeline: () => [{ done: true, length: 20000 }] };
  const look = (/** @type {number} */ at) => fragment.checkFirstStream(sess, () => {}, at);
  fragment.told(quiet, 180000, 500); look(0);
  assert.equal(quiet.truncated, true);
  fragment.told(quiet, 0, 9000); look(0);
  assert.equal(quiet.truncated, true, "Roon may still say");
  fragment.told(quiet, 0, 10500); look(0);
  assert.equal(quiet.truncated, false);
  // Roon was asked to go on from the end of the held stream, and that led nowhere.
  const meta = { truncated: true, repair: { until: 1200, stops: 3, trim: 0 } };
  sess.meta = [meta];
  fragment.told(meta, 15000, 5000); look(600);
  assert.equal(meta.truncated, true, "the repair may still come");
  look(1300);
  assert.equal(meta.truncated, false);
});

test("a whole stream played out over a lost connection is not taken for one cut off, and a known end lets go of one held", () => {
  const meta = { remaining: 0 }, sess = { n: 1, meta: [meta], timeline: () => [{ done: true, length: 50000 }] };
  const hear = (/** @type {number} */ left, /** @type {number} */ at, late = false) => {
    fragment.told(meta, left, at, late);
    fragment.checkFirstStream(sess, () => {}, 0);
    return !!meta.truncated;
  };
  assert.equal(hear(50000, 0), false);
  // 36 s without a report. The phone is at the end, and Roon's clock is still where it last heard of it.
  assert.equal(hear(36000, 50000, true), false);
  assert.equal(hear(1, 50000), false);
  // Held after all, by a clock that lagged longer: Roon at the song's end settles it.
  assert.equal(hear(36000, 50000), true);
  assert.equal(hear(1, 50000), false);
  // The end of the song before is no answer for one Roon has said nothing of yet.
  const fresh = { remaining: 0 };
  fragment.told(fresh, 1, 0);
  assert.equal(fresh.remaining, 0);
});

test("what Roon says is left: 0 while it shows no position, never 0 once it does", () => {
  const { remainingMs } = require("../../lib/phone/stall");
  const at = (/** @type {number | null} */ seek_position) => remainingMs({ now_playing: { length: 200, seek_position } });
  assert.deepEqual([at(null), at(150), at(200), at(203)], [0, 50000, 1, 1]);
});
