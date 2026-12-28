"use strict";
// Listening time reaches the play recorder (2.1.1-t82). The position moves once a second without a zone change, and
// zone-live.js told no hook of it: every track was recorded as 0 seconds heard. The owner's server held 702 plays and
// not one counted, so Smart Picks, Discover and radio's discovery had no artist to start from. scrobble.js and
// zone-live.js were each tested alone, with pushes the other never made: here they run together, as index.js wires them.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createZoneLive } = require("../../lib/zone-live");
const { createScrobbler } = require("../../lib/listening/scrobble");
const playout = require("../../lib/phone/playout");
const { indexSource } = require("../lib/extract");

function wired(playingOut) {
  const ended = [], changed = [];
  const s = createScrobbler({ state: new Map(), history: new Map(), historyEntry: () => null, pushHistory: l => l, match: () => null,
    libraryReady: () => true, store: () => ({ startPlay: p => p.track, endPlay: (id, heard, played) => ended.push([id, Math.round(heard), played]) }),
    runs: { noteTrack() {}, end() {} }, changed() {}, playingOut });
  const live = createZoneLive({ hooks: { added: z => s.update(z), changed: z => { changed.push(z.zone_id); s.update(z); }, ticked: z => s.update(z) } });
  return { live, ended, changed };
}
const zone = (track, pos) => ({ zone_id: "z", display_name: "Desk", state: "playing", outputs: [], queue_items_remaining: 2,
  now_playing: { length: 200, seek_position: pos, three_line: { line1: track, line2: "Act", line3: "Record" } } });
/** The SDK moves the position in the zone it keeps, then says so. */
function play(live, z, from, to) {
  for (let i = from; i <= to; i++) {
    z.now_playing.seek_position = i;
    live.official("Changed", { zones_seek_changed: [{ zone_id: "z", seek_position: i }] });
  }
}

test("THE one: a track heard to its end counts as played", () => {
  const { live, ended, changed } = wired();
  const one = zone("One", 0);
  live.official("Subscribed", { zones: [one] });
  play(live, one, 1, 200);
  assert.deepEqual(changed, [], "a moving position is not a zone change: Radio and the logs are not run each second");
  live.official("Changed", { zones_changed: [zone("Two", 0)] });
  assert.deepEqual(ended, [["One", 200, true]]);
});

test("a track left half way, or skipped through, does not", () => {
  const { live, ended } = wired();
  const one = zone("One", 0);
  live.official("Subscribed", { zones: [one] });
  play(live, one, 1, 90);
  play(live, one, 190, 200);   // a seek is never listening
  live.official("Changed", { zones_changed: [zone("Two", 0)] });
  assert.deepEqual(ended, [["One", 100, false]]);
});

test("a position that has not moved tells nobody", () => {
  let ticks = 0;
  const live = createZoneLive({ hooks: { ticked: () => { ticks++; } } });
  const one = zone("One", 5);
  live.official("Subscribed", { zones: [one] });
  play(live, one, 5, 5);
  assert.equal(ticks, 0);
  play(live, one, 6, 7);
  assert.equal(ticks, 2);
});

test("index.js gives the moving position to the play recorder", () => {
  assert.match(indexSource(), /ticked\(z\) \{ zoneTicked\(z\); \}[\s\S]*function zoneTicked\(z\) \{ desktopRadio\.moved\(z\); listening\.update\(z\); \}/);
  assert.match(indexSource(), /playingOut: \(z, song\) => phoneDevices\(\)\.playingOut\(z, zones, song\)/);
  assert.match(indexSource(), /scrobbleUpdate\(z\); handleRadioZone\(z\);/, "the song just over is counted before radio reads what was played");
});

/** A phone 15 s from the end of "One" when Roon moves on (lib/phone/player.js, the early STMu). */
function phone() {
  let sample = null, at = 0;
  const report = (z, position, early, state = "playing") => {
    sample = playout.observe(sample, z, { session: 1, position, buffered: 200000, state }, { end: 200000, early }, at);
  };
  return { report, later: ms => { at += ms; }, playingOut: (z, song) => playout.playingOut(sample, z, song, at) };
}

test("a song a phone is still playing out when Roon moves on counts as played", () => {
  const p = phone(), { live, ended } = wired(p.playingOut);
  const one = zone("One", 0);
  live.official("Subscribed", { zones: [one] });
  play(live, one, 1, 185);
  p.report(one, 184000, false);
  p.later(1000);
  live.official("Changed", { zones_changed: [zone("Two", 0)] });
  assert.deepEqual(ended, [["One", 200, true]]);
});

test("the last song of a phone's queue, and one Roon loads after, count too", () => {
  for (const next of [{ ...zone("One", 0), state: "stopped", now_playing: undefined }, zone("Two", 0)]) {
    const p = phone(), { live, ended } = wired(p.playingOut);
    const one = zone("One", 0);
    live.official("Subscribed", { zones: [one] });
    play(live, one, 1, 185);
    p.report(one, 185000, true);
    if (next.state === "playing") live.official("Changed", { zones_changed: [{ ...zone("Two", 0), state: "loading" }] });
    p.later(4000);
    live.official("Changed", { zones_changed: [next] });
    assert.deepEqual(ended, [["One", 200, true]]);
  }
});

test("a song skipped on a phone, before it is being played out, does not", () => {
  const p = phone(), { live, ended } = wired(p.playingOut);
  const one = zone("One", 0);
  live.official("Subscribed", { zones: [one] });
  play(live, one, 1, 178);
  p.report(one, 178000, false);
  live.official("Changed", { zones_changed: [zone("Two", 0)] });
  assert.deepEqual(ended, [["One", 178, false]]);
});

test("a phone playing out another song, or one it finished long ago, adds nothing", () => {
  const p = phone(), one = zone("One", 0);
  p.report(one, 186000, true);
  const song = { track: "One", artist: "Act", album: "Record" };
  assert.equal(p.playingOut(one, song), true);
  assert.equal(p.playingOut(one, { ...song, track: "Other" }), false);
  assert.equal(p.playingOut({ ...one, zone_id: "other" }, song), false);
  p.later(20000);
  assert.equal(p.playingOut(one, song), false);
});
