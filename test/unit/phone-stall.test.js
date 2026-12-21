"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStallRecovery } = require("../../lib/phone/stall");

function setup() {
  let time = 0;
  const actions = [];
  const song = { three_line: { line1: "Song" }, length: 120, seek_position: 2, queue_item_id: 5 };
  const zone = { zone_id: "phone", state: "playing", now_playing: song, is_seek_allowed: true };
  const observe = createStallRecovery({
    zone: () => zone,
    media: { settings: () => ({}), transport: { seek: (...args) => actions.push(args.slice(0, 3)) } },
    control: (id, op) => actions.push([id, op]),
  }, () => time, () => {});
  return { actions, zone, song, report(at, patch = {}, empty = false, headers = false) {
    time = at;
    observe({ session: 1, position: 50000, buffered: 50000, state: "buffering", ...patch }, empty, headers);
  } };
}

test("a pause, another song, a seek or a changed output cancels the pending recovery", () => {
  for (const change of [
    ({ zone }) => { zone.state = "paused"; },
    ({ song }) => { song.queue_item_id++; },
    ({ song }) => { song.seek_position += 30; },
    ({ zone }) => { zone.zone_id = "office"; },
  ]) {
    const f = setup();
    f.report(0);
    change(f);
    f.report(12000);
    assert.deepEqual(f.actions, []);
  }
});

test("progress, a new session or a paused phone restarts the wait", () => {
  for (const update of [{ buffered: 53000 }, { position: 51000 }, { session: 2 }, { state: "paused" }]) {
    const f = setup();
    f.report(0);
    f.report(11000, update);
    assert.deepEqual(f.actions, []);
  }
});

test("successful play restores the retry budget and seeking never goes below zero", () => {
  const f = setup();
  f.report(0);
  f.report(10000);
  f.report(11000, { state: "playing" });
  f.report(22000, { state: "playing", position: 61000 });
  f.song.seek_position = 22;
  f.report(23000);
  f.report(33000);
  assert.deepEqual(f.actions, [["phone", "absolute", 0], ["phone", "absolute", 19]]);
});

test("a confirmed empty resume retries near the saved position while the clip is still playing", () => {
  const f = setup();
  f.song.length = 700;
  f.song.seek_position = 306.119;
  const dry = { position: 0, buffered: 0 };
  f.report(500, dry, true);
  assert.deepEqual(f.actions, []);
  f.report(1500, dry, true);
  f.report(2500, dry, true);
  assert.deepEqual(f.actions, [["phone", "absolute", 305]]);
  f.report(3100, { ...dry, session: 2 }, true);
  f.report(4100, { ...dry, session: 2 }, true);
  assert.deepEqual(f.actions, [["phone", "absolute", 305], ["phone", "pause"]]);
});

test("a slow start, progress, a pause, another song or a seek cannot fast-retry", () => {
  for (const change of ["slow", "audio", "pause", "track", "seek"]) {
    const f = setup();
    const dry = { position: 0, buffered: 0 };
    f.report(500, dry);
    if (change === "track") f.song.queue_item_id++;
    if (change === "pause") f.zone.state = "paused";
    if (change === "seek") f.song.seek_position = 32;
    if (change === "audio") dry.buffered = 100;
    f.report(1500, dry, change !== "slow");
    assert.deepEqual(f.actions, []);
  }
});

function unpause(patch = {}) {
  const f = setup();
  f.zone.outputs = [{ output_id: "speaker" }];
  f.song.seek_position = 78;
  const paused = { ...f.zone, state: "paused", now_playing: { ...f.song }, ...patch };
  require("../../lib/zone-resume").changed(paused, f.zone, 0);
  f.song.seek_position = 0;
  return f;
}

const zero = { position: 0, buffered: 0 };

test("an empty decoder and a terminal error use the confirmed unpause only once", () => {
  for (const terminal of [true, false]) {
    const f = unpause();
    f.report(100, zero, !terminal);
    const failed = terminal ? { ...zero, state: "stopped", error: "audio" } : zero;
    f.report(650, failed, !terminal);
    f.report(1300, failed, !terminal);
    assert.deepEqual(f.actions, [["phone", "absolute", 77]]);
    f.report(1500, { ...failed, session: 2 }, !terminal);
    if (!terminal) f.report(2100, { ...failed, session: 2 }, true);
    assert.deepEqual(f.actions, [["phone", "absolute", 77], ["phone", "pause"]]);
  }
});

test("a seek to zero, a different session or any audio invalidates the saved point", () => {
  for (const event of ["seek", "session", "buffered", "playing", "expired", "moved"]) {
    const f = unpause();
    f.report(0, zero);
    if (event === "seek") {
      const { controlMedia, controlsFor } = require("../../lib/phone/media");
      const media = { settings: () => ({}), transport: { seek: (id, how, to) => assert.equal(to, 0) } };
      controlMedia(f.zone, media, { track: controlsFor(f.zone, media).track, op: "seek", value: 0 }, {});
    }
    if (event === "session") f.report(1000, { ...zero, session: 2 });
    if (event === "buffered") f.report(1000, { ...zero, buffered: 100 });
    if (event === "playing") f.report(1000, { ...zero, state: "playing" });
    if (event === "moved") f.song.seek_position = 35;
    f.report(event === "expired" ? 21000 : 10500, zero);
    assert.deepEqual(f.actions, [], event);
  }
});

test("a new play or a different queue item or output cannot borrow an earlier position", () => {
  for (const patch of [{ state: "playing" }, { outputs: [{ output_id: "other" }] },
    { now_playing: { ...setup().song, seek_position: 78, queue_item_id: 6 } },
    { now_playing: { ...setup().song, seek_position: 10 } }]) {
    const f = unpause(patch);
    f.report(0, zero);
    f.report(10000, zero);
    assert.deepEqual(f.actions, [["phone", "absolute", 0]]);
  }
});

test("an open FLAC header without frames can recover a confirmed resume before the 10s deadline", () => {
  const f = unpause();
  for (const at of [500, 1500, 2500]) f.report(at, zero);
  assert.deepEqual(f.actions, []);
  f.report(3500, zero, false, true);
  f.report(4500, zero, false, true);
  assert.deepEqual(f.actions, [["phone", "absolute", 77]]);
});

test("header-only input cannot fast seek a fresh start, pause, changed song, progress or replacement", () => {
  for (const event of ["fresh", "pause", "changed", "progress", "session", "seek", "stale"]) {
    const f = event === "fresh" ? setup() : unpause();
    f.report(500, zero);
    if (event === "pause") f.zone.state = "paused";
    if (event === "changed") f.song.queue_item_id++;
    if (event === "progress") f.report(1500, { ...zero, buffered: 200 });
    if (event === "seek") require("../../lib/zone-resume").cancel(f.zone);
    if (event === "session") f.report(1500, { ...zero, session: 2 });
    f.report(3500, zero, false, event !== "stale");
    f.report(4500, zero, false, event !== "stale");
    assert.deepEqual(f.actions, [], event);
  }
});
