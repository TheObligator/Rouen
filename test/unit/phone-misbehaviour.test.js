"use strict";
// What Roon has actually done to the owner's phone, as streams (test/lib/fake-squeeze-core.js) and as the shared logs
// replayed (test/fixtures/phone-logs, test/lib/fake-roon-zone.js). A new way to misbehave seen in a log goes here first.
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPhonePlayer } = require("../../lib/phone/player");
const { strm, flac, createFakeCore } = require("../lib/fake-squeeze-core");
const { createPhoneZone } = require("../lib/fake-roon-zone");
const { HOLD_MS } = require("../../lib/phone/commands");
const { fakeSpawn } = require("../lib/fake-ffmpeg");

const ID = "0123456789abcdef0123456789abcdef";
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** A phone's player joined to the fake Core, playing a 3 minute song by Roon's account. */
async function join(t, bodies, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-bad-"));
  const core = await createFakeCore(bodies);
  const sent = [], asked = [];
  const zone = { zone_id: "phone", state: "playing", is_seek_allowed: true,
    now_playing: { queue_item_id: 41, length: 180, seek_position: 60, three_line: { line1: "Song" } } };
  const p = createPhonePlayer({ dir, ffmpeg: () => "ffmpeg", spawn: fakeSpawn(), version: "2.1.1-t84", send: (c) => sent.push(c),
    recovery: { zone: () => zone, control: (id, op, done) => { asked.push(op); done(null); },
      media: { settings: () => ({}), transport: { seek: (id, how, s, done) => { asked.push("seek " + s); done(null); } } } },
    connect: (o) => net.connect({ host: "127.0.0.1", port: o.port === 3483 ? core.port : o.port }), ...options },
  { deviceId: ID, name: "Phone", quality: "opus", host: "127.0.0.1" });
  t.after(() => { p.stop(); core.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  p.start();
  await core.waitFor(() => core.got.some((m) => m.op === "HELO"));
  return { core, p, sent, asked };
}

for (const [what, body] of Object.entries({
  "an empty stream": flac(44100, 16, 0), "a header and nothing more": { data: flac(44100, 16, 0), hold: true },
  "a song cut off after 2 s": flac(44100, 16, 2000), "a stream that breaks off": { data: flac(44100, 16, 2000), torn: true } })) {
  test(what + ": Roon is never told the song ended, and the phone's recovery is one seek, then a pause", async (t) => {
    let clock = 100000;
    const { core, p, sent, asked } = await join(t, { "/bad": body }, { now: () => clock });
    const reported = async (session) => {
      core.open("/bad");
      await core.waitFor(() => sent.some((c) => c.op === "open" && c.session === session), 4000, "session " + session);
      await sleep(100);
      const sound = p.info().timeline[0]?.length > 1000 ? 2000 : 0;
      if (sound) p.report({ session, state: "playing", position: 100, buffered: sound, coreRemaining: 120000 });
      for (let i = 0; i < 4; i++) {
        p.report({ session, state: "buffering", position: sound, buffered: sound, coreRemaining: 118000 });
        clock += 5000;
      }
    };
    await reported(1);
    assert.equal(asked.length, 1, String(asked));
    assert.match(asked[0], /^seek 5\d$/);
    await core.stops([50]);
    await core.waitFor(() => sent.at(-1).op === "stop");
    await reported(2);
    assert.deepEqual(asked.slice(1), ["pause"], "it must not go on seeking");
    assert.ok(!core.events().includes("STMu"), "an underrun moves the queue on");
  });
}

test("a stream that opens late still opens once, and plays", async (t) => {
  const { core, p, sent, asked } = await join(t, { "/late": { data: flac(44100, 16, 20000), after: 1500 } });
  core.open("/late");
  await core.waitFor(() => p.info().timeline[0]?.done, 5000, "the late audio");
  assert.deepEqual(sent.map((c) => c.op), ["open"]);
  assert.equal(Math.round(p.info().timeline[0].length), 20000);
  assert.deepEqual(asked, []);
});

// ---------------------------------------------------------------------------
// The shared logs
// ---------------------------------------------------------------------------

const LOGS = path.join(__dirname, "..", "fixtures", "phone-logs");
/** @returns {{ at: number, what: string }[]} */
const read = (name) => fs.readFileSync(path.join(LOGS, name), "utf8").split("\n").filter((l) => l && !l.startsWith("#")).map((l) => {
  const m = /^(\d+) (.+)$/.exec(l);
  assert.ok(m, name + ": " + l);
  return { at: Number(m[1]), what: m[2] };
});

test("the fixtures' lines are times and known events, and their notes hold no address or id", () => {
  const known = /^(Pause reason=\d state=\d|Phone sending (pause|stop) to Roon|Worker (open|stop|pause|play)|Dispatch \[id\] after \d+ ms|Play HTTP \d+|next HTTP \d+ after \d+ ms|play reply lost while audio is running|Retry cached Play after confirming idle queue|(previous|next) pressed \[id\]|previous already pending|previous HTTP \d+ after \d+ ms|play open=\w+ ready=\w+ reserve=-?\d+ preview=\w+ checking=\w+)$/;
  const names = fs.readdirSync(LOGS);
  assert.ok(names.length >= 5);
  for (const name of names) {
    for (const { what } of read(name)) assert.match(what, known, name);
    const notes = fs.readFileSync(path.join(LOGS, name), "utf8").split("\n").filter((l) => l.startsWith("#")).join("\n");
    assert.ok(!/\d+\.\d+\.\d+\.\d+|[0-9a-f]{8,}|@|https?:/i.test(notes), name);
  }
});

for (const name of ["resume-1.7s.txt", "slow-open-6.2s.txt", "next-four-stops.txt", "next-stop-with-open.txt"]) {
  test("replayed, " + name + ": Roon's stops and opens leave the phone with one open stream, playing", async (t) => {
    const { core, sent } = await join(t, { "/old": { data: flac(44100, 16, 60000), hold: true }, "/new": flac(44100, 16, 20000) });
    core.open("/old");
    await core.waitFor(() => sent.length === 1);
    // As the phone's log has them, the long quiet between left out.
    const steps = read(name).filter((e) => e.what.startsWith("Worker "));
    let before = steps[0].at;
    for (const { at, what } of steps) {
      await sleep(Math.min(at - before, 400));
      before = at;
      if (what === "Worker open") core.open("/new");
      else core.send("strm", strm({ cmd: what === "Worker pause" ? "p" : "q" }));
    }
    await core.waitFor(() => sent.at(-1).op === "open", 2000, "the new stream");
    await sleep(150);
    assert.deepEqual(sent.slice(1).map((c) => "Worker " + c.op), steps.map((e) => e.what));
    assert.deepEqual([sent.at(-1).op, sent.at(-1).play, sent.at(-1).session], ["open", true, 2]);
  });
}

/** The phone's taps, and its own second tries, at the times the log has them. */
async function replay(p, name) {
  const plays = [];
  for (const { at, what } of read(name)) {
    await p.pass(at - p.at());
    if (/^Phone sending pause/.test(what)) p.phone("pause");
    if (/^(play open=|Retry cached Play)/.test(what)) { plays.push(p.at()); p.phone("play"); }
  }
  await p.pass(10000);
  return plays;
}

test("replayed, slow-open-6.2s.txt: Roon gets one Play, and ends playing (t75)", async (t) => {
  const p = createPhoneZone(t, "slow", { state: "playing" });
  await replay(p, "slow-open-6.2s.txt");
  assert.deepEqual(p.ops(), ["pause", "play"]);
  assert.equal(p.zone().state, "playing");
});

test("replayed, half-closed-hang.txt: no seek to where Roon already is, so the zone doesn't hang (t80)", async (t) => {
  const p = createPhoneZone(t, "halfClosed", { state: "playing" });
  await replay(p, "half-closed-hang.txt");
  assert.deepEqual(p.ops().slice(0, 2), ["pause", "play"]);
  assert.equal(p.count("seek"), 0);
  assert.equal(p.zone().state, "playing");
});

test("replayed against a zone that hangs anyway: each of the phone's four tries is one Play, 10 s or more apart", async (t) => {
  const p = createPhoneZone(t, "deaf", { state: "playing" });
  const tries = await replay(p, "half-closed-hang.txt");
  const plays = p.taken.filter((x) => x.op === "play").map((x) => x.at);
  assert.equal(p.zone().state, "paused", "it hung");
  assert.equal(tries.length, 4);
  assert.ok(HOLD_MS < 10000, "a try 10 s on would join one that is already dead");
  assert.equal(plays.length, 4);
  for (let i = 1; i < plays.length; i++) assert.ok(plays[i] - plays[i - 1] >= 10000, String(plays));
});

test("replayed, previous-hang.txt: the first Previous is answered at once with the song Roon chose, and the second goes back one", async (t) => {
  const p = createPhoneZone(t, "hangsBack", { state: "playing", at: 119 });
  const steps = read("previous-hang.txt");
  const first = p.phone("previous");
  await p.pass(steps.find((e) => e.what === "previous already pending").at);
  assert.equal(first.code, 200, "Roon took it: the phone must not be told it failed");
  assert.equal(p.zone().state, "loading");
  assert.deepEqual([first.body.now.title, first.body.now.state, first.body.now.seek], ["Song 42", "loading", null]);
  const second = p.phone("previous", { track: first.body.now.controls.track });
  await p.pass(1000);
  assert.equal(second.code, 200);
  assert.deepEqual(p.ops(), ["previous", "previous"]);
  assert.deepEqual([second.body.now.title, p.zone().state], ["Song 41", "playing"]);
});

test("a skip asked of a song Roon has left is refused with the song it is on, and a lost Previous can be asked after", async (t) => {
  const p = createPhoneZone(t, "quick", { state: "playing", at: 119 });
  const stale = p.phone("next", { track: "f".repeat(64) });
  await p.pass(500);
  assert.equal(stale.code, 409);
  assert.deepEqual([stale.body.changed, stale.body.now.title], [true, "Song 42"]);
  assert.deepEqual(p.ops(), []);
  const operation = "12345678-1234-1234-1234-123456789abc";
  p.phone("previous", { operation });
  await p.pass(1000);
  const asked = p.phone("outcome", { operation });
  await p.pass(100);
  assert.deepEqual([asked.body.outcome, asked.body.now.title], ["accepted", "Song 41"]);
});
