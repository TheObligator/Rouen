"use strict";
// One owner for what Rouen asks Roon to do on a phone's zone (lib/phone/commands.js, dev/design/android-app.md §4.10.1).
// Run through the real routes, against a Roon that misbehaves as the owner's logs showed (test/lib/fake-roon-zone.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPhoneZone, MANNERS } = require("../lib/fake-roon-zone");
const { createPhoneCommands, SUPERSEDED, HOLD_MS, AUTOMATIC, REASONS } = require("../../lib/phone/commands");
const { createStallRecovery } = require("../../lib/phone/stall");

const every = /** @type {(keyof typeof MANNERS)[]} */ (Object.keys(MANNERS));

test("THE one: one tap is one Play, whatever Roon does with it", async (t) => {
  for (const manner of every) for (const drift of [false, true]) {
    const p = createPhoneZone(t, manner, { drift });
    const reply = p.phone("play");
    await p.pass(20000);
    assert.equal(p.count("play"), 1, manner + (drift ? " with a correction: " : ": ") + p.ops());
    assert.equal(reply.code, 200, manner);
    // One the zone hung on, and the one Roon gave up on, are the person's to ask again.
    if (!["frozen", "deaf", "givesUp"].includes(manner) && !(manner === "halfClosed" && drift)) assert.equal(p.zone().state, "playing", manner);
    assert.equal(p.count("seek"), drift ? 1 : 0, manner);
  }
});

test("THE one: a Pause cancels a Play wherever it is, and nothing plays after it", async (t) => {
  for (const manner of every) for (const drift of [false, true]) for (const wait of [0, 50, 250, 450, 700, 1550, 2900, 3150, 5000]) {
    const said = manner + (drift ? " with a correction" : "") + ", paused after " + wait + " ms";
    const p = createPhoneZone(t, manner, { drift });
    p.phone("play");
    await p.pass(wait);
    p.phone("pause");
    await p.pass(12000);
    assert.ok(p.count("pause") >= 1, said);
    assert.ok(p.ops().lastIndexOf("play") < p.ops().indexOf("pause"), said + ": " + p.ops());
    assert.notEqual(p.zone().state, "playing", said);
  }
});

test("a Pause also stops a Play that another command has already replaced", async (t) => {
  // Play waits its turn on the private protocol, then Next, then Pause: the turn never comes for any of them.
  const p = createPhoneZone(t, "nativeBusy");
  p.phone("play");
  await p.pass(100);
  p.phone("next");
  await p.pass(100);
  p.phone("pause");
  await p.pass(5000);
  assert.deepEqual(p.ops(), ["next", "pause"]);
  assert.equal(p.zone().state, "paused");
});

test("whoever asks while the stream opens joins the Play on its way: phone, page and radio", async (t) => {
  const p = createPhoneZone(t, "slow");
  const first = p.phone("play");
  await p.pass(1000);
  const page = p.web("play");
  await p.pass(3000);   // past the 3 s Roon had to show it: not failed, and still opening
  assert.equal(first.code, 200);
  assert.deepEqual([page.code, page.body.ok], [200, true]);
  const again = p.phone("play");
  let radio;
  p.owner.control("phone", "play", (err) => { radio = err; }, "radio");
  assert.equal(again.code, 200);
  assert.equal(radio, null);
  await p.pass(4000);
  assert.equal(p.zone().state, "playing");
  assert.equal(p.count("play"), 1);
  // Open, so the next one is new.
  p.phone("pause");
  await p.pass(1000);
  p.phone("play");
  await p.pass(8000);
  assert.equal(p.count("play"), 2);
  assert.equal(p.zone().state, "playing");
});

test("a Play Roon gave up on, or never showed, can be asked again", async (t) => {
  const gaveUp = createPhoneZone(t, "givesUp");
  gaveUp.phone("play");
  await gaveUp.pass(2500);
  assert.equal(gaveUp.zone().state, "paused");
  gaveUp.phone("play");
  await gaveUp.pass(6000);
  assert.equal(gaveUp.count("play"), 2);
  assert.equal(gaveUp.zone().state, "playing");

  const frozen = createPhoneZone(t, "frozen");
  frozen.phone("play");
  await frozen.pass(HOLD_MS - 500);
  frozen.phone("play");
  assert.equal(frozen.count("play"), 1);
  await frozen.pass(1000);
  assert.equal(frozen.count("play"), 2, "the one that joined goes, once the first is given up");
  await frozen.pass(HOLD_MS * 3);
  assert.equal(frozen.count("play"), 2, "and only that one");
  frozen.phone("play");
  assert.equal(frozen.count("play"), 3);
});

// PlayerService asks again by itself about 5 s after a Play that opened no live stream, or 12 when its answer was lost.
test("the app's own second try, 5 s on, is kept: it goes if the first never plays, and not if it does", async (t) => {
  for (const [manner, plays] of [["deaf", 2], ["givesUp", 2], ["slow", 1], ["slowOff", 1], ["slowBusy", 1], ["loading", 1]]) {
    const p = createPhoneZone(t, manner);
    p.phone("play");
    await p.pass(manner === "givesUp" || manner === "loading" ? 1500 : 5000);
    assert.equal(p.phone("play").code, 200, manner);
    assert.equal(p.count("play"), 1, manner + ": a second Play during the opening");
    await p.pass(20000);
    assert.equal(p.count("play"), plays, manner);
    assert.equal(p.zone().state, manner === "deaf" ? "paused" : "playing", manner);
  }
  // Anything newer takes its place, and automatic commands leave nothing behind.
  for (const by of ["pause", "queue", "all"]) {
    const p = createPhoneZone(t, "deaf");
    p.phone("play");
    await p.pass(5000);
    p.phone("play");
    if (by === "pause") p.phone("pause"); else if (by === "queue") p.owner.newQueue("Rouen Phone"); else p.owner.pausingAll();
    await p.pass(20000);
    assert.equal(p.count("play"), 1, by);
  }
  const radio = createPhoneZone(t, "deaf");
  radio.phone("play");
  radio.owner.control("phone", "play", () => {}, "radio");
  await radio.pass(4000);
  radio.owner.control("phone", "play", () => {}, "radio");
  await radio.pass(20000);
  assert.equal(radio.count("play"), 1);
});

test("a Play still opening is paused when it starts, though other commands or Pause all came between", async (t) => {
  for (const [said, between] of Object.entries({
    "Pause, Pause": async (p) => { p.phone("pause"); await p.pass(1000); p.phone("pause"); },
    "seek, Pause": async (p) => { p.phone("pause"); await p.pass(500); p.seekTo(30); await p.pass(1000); p.phone("pause"); },
    "Pause all": async (p) => { p.owner.pausingAll(); } })) {
    // Each Pause pressed while it opens is lost, and with Pause all, which goes past the owner, the first of the repeat.
    const p = createPhoneZone(t, { openMs: 6200, losePauses: said === "Pause all" ? 1 : 2 });
    p.phone("play");
    await p.pass(1000);
    await between(p);
    await p.pass(17500);
    assert.equal(p.count("play"), 1, said);
    assert.notEqual(p.zone().state, "playing", said + ": " + p.ops());
  }
});

test("music put on by a way nobody told the owner of is not paused as the Play it cancelled", async (t) => {
  const p = createPhoneZone(t, "deaf");
  p.phone("play");
  await p.pass(1000);
  p.phone("pause");
  await p.pass(1000);
  const before = p.count("pause");
  p.show("playing", 0, { queue_item_id: 99 });
  await p.pass(10000);
  assert.equal(p.count("pause"), before);
  assert.equal(p.zone().state, "playing");
});

test("a seek waiting for a Play that never came is dropped, not sent at a zone that hangs", async (t) => {
  const p = createPhoneZone(t, "deaf");
  p.phone("play");
  let got;
  p.owner.seek("phone", "absolute", 60, (err) => { got = err; }, "saved");
  await p.pass(HOLD_MS + 1000);
  assert.equal(got, SUPERSEDED);
  assert.equal(p.count("seek"), 0);
});

test("a page's command overtaken by a newer one is not an error on the page", async (t) => {
  const p = createPhoneZone(t, "nativeBusy");
  const replies = [p.web("play"), p.seekTo(20), p.seekTo(30), p.web("pause")];
  await p.pass(10000);
  for (const r of replies) assert.deepEqual([r.code, r.body.ok], [200, true]);
});

test("Pause all stops a saved queue being restored on every zone", (t) => {
  const paused = [];
  const zones = { a: { zone_id: "a", state: "paused", outputs: [] }, b: { zone_id: "b", state: "playing", outputs: [] } };
  createPhoneCommands({ control() {}, seek() {} }, { zones: () => zones, isPhone: () => true, paused: (id) => paused.push(id), log() {} }).pausingAll();
  assert.deepEqual(paused, ["a", "b"]);
});

test("a recovery's Pause waits behind the recovery's own seek", async (t) => {
  const p = createPhoneZone(t, "quick", { state: "playing" });
  p.owner.seek("phone", "absolute", 60, () => {}, "stall");
  p.owner.control("phone", "pause", () => {}, "stall");
  assert.deepEqual(p.ops(), ["seek"]);
  await p.pass(2000);
  assert.deepEqual(p.ops(), ["seek", "pause"]);
});

test("only a Pause or Stop is repeated, once, and only while it is the newest", async (t) => {
  const lost = createPhoneZone(t, "losesPause", { state: "playing" });
  lost.phone("pause");
  await lost.pass(8000);
  assert.deepEqual(lost.ops(), ["pause", "pause"]);
  assert.equal(lost.zone().state, "paused");

  const overtaken = createPhoneZone(t, "losesPause", { state: "playing" });
  overtaken.phone("pause");
  await overtaken.pass(1000);
  overtaken.phone("play");
  await overtaken.pass(8000);
  assert.deepEqual(overtaken.ops(), ["pause", "play"]);
  assert.equal(overtaken.zone().state, "playing");

  for (const [op, ask] of [["next", (p) => p.phone("next")], ["seek", (p) => p.seekTo(30)], ["play", (p) => p.phone("play")]]) {
    const p = createPhoneZone(t, "frozen", { state: op === "play" ? "paused" : "playing" });
    ask(p);
    await p.pass(8000);
    assert.equal(p.count(op), 1, op);
  }
});

test("two taps on Next skip twice", async (t) => {
  const p = createPhoneZone(t, "quick", { state: "playing" });
  p.phone("next");
  await p.pass(50);
  p.phone("next");
  await p.pass(1000);
  assert.deepEqual(p.ops(), ["next", "next"]);
});

test("the toggle is what the button meant, never one that undoes a Play on its way", async (t) => {
  for (const press of ["phone", "web"]) {
    const p = createPhoneZone(t, "slow");
    p[press]("playpause");
    await p.pass(1000);
    p[press]("playpause");
    await p.pass(1000);
    p[press]("playpause");
    await p.pass(8000);
    assert.deepEqual(p.ops(), ["play", "pause", "play"], press);
    assert.equal(p.zone().state, "playing");
  }
});

test("an automatic command never takes over from a person's, and says so to who asked", async (t) => {
  assert.deepEqual([...AUTOMATIC].sort(), ["fragment", "radio", "saved", "stall"]);
  for (const [person, why, op, sent] of [
    ["pause", "radio", "play", false], ["pause", "stall", "seek", false], ["next", "stall", "seek", false], ["next", "stall", "pause", false],
    ["next", "radio", "play", true], ["play", "saved", "seek", true], ["play", "stall", "pause", false]]) {
    const p = createPhoneZone(t, "quick", { state: person === "play" ? "paused" : "playing" });
    p.phone(person);
    let got;
    const done = (err) => { got = err || null; };
    if (op === "seek") p.owner.seek("phone", "absolute", 60, done, why); else p.owner.control("phone", op, done, why);
    const said = person + " then " + why + " " + op;
    assert.deepEqual(p.ops(), [person], said + ": sent at once");
    await p.pass(5000);
    // Radio's Play is for whatever is queued, so a song that changed under it doesn't matter.
    assert.deepEqual(p.ops(), sent ? [person, op] : [person], said);
    assert.equal(got, sent ? null : SUPERSEDED, said);
  }
});

test("an automatic command that waited is dropped by a newer Pause, seek, queue or Pause all", async (t) => {
  for (const by of ["pause", "seek", "queue", "all"]) {
    const p = createPhoneZone(t, "slow");
    p.phone("play");
    let got;
    p.owner.seek("phone", "absolute", 60, (err) => { got = err; }, "saved");
    if (by === "pause") p.phone("pause");
    if (by === "seek") p.seekTo(30);
    if (by === "queue") p.owner.newQueue("phone");
    if (by === "all") p.owner.pausingAll();
    assert.equal(got, SUPERSEDED, by);
    await p.pass(10000);
    assert.ok(!p.taken.some((x) => x.value === 60), by);
  }
});

test("stall recovery keeps its one retry when a person's command came first", async (t) => {
  const p = createPhoneZone(t, "quick", { state: "playing" });
  const observe = createStallRecovery({ zone: p.zone, media: p.media, control: p.owner.control }, Date.now, () => {});
  const dry = () => observe({ session: 1, position: 0, buffered: 0, state: "buffering" }, true);
  dry();
  await p.pass(600);
  p.seekTo(101);
  assert.equal(dry(), false, "it says it recovers, and nothing was sent");   // asked while the seek is in flight
  assert.deepEqual(p.taken.map((x) => x.value), [101]);
  await p.pass(3000);
  dry(); await p.pass(600); dry();
  await p.pass(1000);
  assert.deepEqual(p.taken.map((x) => x.value), [101, 100], "the retry was spent on a command that was never sent");
  assert.equal(p.count("pause"), 0);
});

test("the log names every command, who asked, and how it ended", async (t) => {
  const p = createPhoneZone(t, "slow");
  p.phone("play");
  await p.pass(1000);
  p.web("play");
  await p.pass(7000);
  p.owner.seek("phone", "absolute", 60, () => {}, "stall");
  await p.pass(1000);
  p.web("pause");
  await p.pass(1000);
  const log = p.lines.join("\n");
  for (const line of [/^#1 play on Rouen Phone \(phone button\)$/m, /^#2 play on Rouen Phone \(web page\): joins #1/m, /^#1 play: not shown after 3\d\d\d ms, so held/m,
    /^#1 play: playing after 6[23]\d\d ms$/m, /^#3 seek to 60s on Rouen Phone \(stall recovery\)$/m, /^#4 pause on Rouen Phone \(web page\)$/m, /^#4 pause: taken after \d+ ms$/m])
    assert.match(log, line);
  // Nothing reached Roon without a line that says why.
  const reasons = Object.values(REASONS).join("|");
  assert.equal(p.lines.filter((l) => new RegExp("^#\\d+ .*\\((" + reasons + ")\\)$").test(l)).length, p.taken.length);
});

test("a zone with no phone goes straight on, resends and toggle as they were; its Pause is still told", () => {
  const asked = [], paused = [];
  const next = { control: (...a) => asked.push(a.slice(0, 2).concat(a[3] === undefined)), seek: (...a) => asked.push([a[0], a[2], a[4] === undefined]) };
  const owner = createPhoneCommands(next, { zones: () => ({ den: { zone_id: "den", outputs: [] } }), isPhone: () => false, paused: (id) => paused.push(id), log: () => {} });
  owner.control("den", "playpause", () => {});
  owner.control("den", "pause", () => {});
  owner.seek("den", "absolute", 5, () => {});
  owner.control("gone", "play", () => {});
  assert.deepEqual(asked, [["den", "playpause", true], ["den", "pause", true], ["den", 5, true], ["gone", "play", true]]);
  assert.deepEqual(paused, ["den"]);
});

test("a phone in a group, or named by its output, is still the phone's", async (t) => {
  const p = createPhoneZone(t, "slow");
  p.owner.control("pixel", "play", () => {});
  p.phone("play");
  await p.pass(1000);
  assert.equal(p.count("play"), 1);
  p.owner.newQueue("phone");
  p.zone().outputs.push({ output_id: "den" });
  p.web("play"); p.web("play");
  assert.equal(p.count("play"), 2, "one more, not two");
});
