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
  return { actions, zone, song, report(at, patch = {}) {
    time = at;
    observe({ session: 1, position: 50000, buffered: 50000, state: "buffering", ...patch });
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
