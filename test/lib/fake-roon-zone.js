"use strict";
// A phone's zone in Roon as the owner's logs of 2026-12-20 to 12-27 showed it, misbehaving on request, with Rouen's own
// routes, native-first transport and command owner in front of it. It is a fake: it replays what those logs showed, and
// is not evidence of what Roon does otherwise (CLAUDE.md, "Tests"). Time is the test's (t.mock.timers).
//
// What Roon can do wrong (MANNERS):
//   quick        Play shows after 0.3 s
//   slow         the stream takes 6.2 s to open, shown paused until then; a second Play meanwhile leaves it paused (t75)
//   loading      shown loading, playing after 5 s
//   givesUp      shown loading, then paused again after 2 s, once
//   halfClosed   the last pause's suspend never finished: a seek and then Play hangs the zone (t80)
//   frozen       takes everything, does nothing
//   deaf         pauses, then takes every Play and never starts (the 13 minutes of 2026-12-26)
//   losesPause   the first Pause has no effect
//   silentSeek   a seek is never answered, nor done (t78)
//   nativeOff    the private protocol takes nothing; the official API does
//   nativeBusy   the private protocol's turn doesn't come within 0.5 s, then the official API takes it
//   hangsBack    Previous shows the song loading with no position, and never opens it; the next skip frees it (2026-12-29)
//   slowOff, slowBusy   as slow, by the official API, which answers at once and says nothing of the sound
const assert = require("node:assert/strict");
const { createZoneLive } = require("../../lib/zone-live");
const { createDevices } = require("../../lib/phone/devices");
const { createNativeFirst, mountTransport } = require("../../lib/routes/transport");
const { createPhoneCommands } = require("../../lib/phone/commands");
const { mountPhone } = require("../../lib/phone/routes");
const { look, shows } = require("../../lib/roon-direct/transport");

const MANNERS = Object.freeze({
  quick: { openMs: 300 }, slow: { openMs: 6200 }, loading: { openMs: 5000, loading: true }, givesUp: { openMs: 5000, loading: true, givesUp: 1 },
  halfClosed: { openMs: 1700, halfClosed: true }, frozen: { frozen: true }, deaf: { deaf: true }, losesPause: { openMs: 300, losePauses: 1 },
  silentSeek: { openMs: 300, silentSeek: true }, nativeOff: { openMs: 300, notSent: 0 }, nativeBusy: { openMs: 300, notSent: 500 },
  hangsBack: { openMs: 300, hangsBack: true },
  slowOff: { openMs: 6200, notSent: 0 }, slowBusy: { openMs: 6200, notSent: 500 },
});
const DEVICE = "a".repeat(32), LINK = "b".repeat(32), WAIT_MS = 3000;

/** @param {any} t the test, for its timers @param {keyof typeof MANNERS | object} manner @param {{ state?: string, at?: number, drift?: boolean }} [o] */
function createPhoneZone(t, manner, o = {}) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 });
  const m = { ...(typeof manner === "string" ? MANNERS[manner] : manner) };
  const live = createZoneLive({});
  const devices = createDevices({ host: () => "", makePlayer: () => assert.fail("no player here") });
  devices.mirror([{ device_id: DEVICE, link: LINK, online: true, zone: "Rouen Phone" }]);
  /** What reached Roon, in order. */
  const taken = [];
  const lines = [];
  let owner = null, opening = null, soughtAt = -Infinity, song = 42;

  function show(state, seek, fields = {}) {
    const was = live.map.phone;
    const z = { zone_id: "phone", display_name: "Rouen Phone", state, is_seek_allowed: true, queue_items_remaining: 20,
      outputs: [{ output_id: "pixel" }], now_playing: { three_line: { line1: "Song " + song, line2: "Artist", line3: "Album" },
        length: 222, queue_item_id: song, seek_position: seek ?? was?.now_playing.seek_position ?? 0, ...fields } };
    if (was) live.official("Changed", { zones_changed: [z] }); else live.official("Subscribed", { zones: [z] });
    owner?.observe(live.map.phone);
  }
  const zone = () => live.map.phone;
  function stopOpening() { for (const timer of opening || []) clearTimeout(timer); opening = null; }

  /** Roon takes a command. @param {string} op @param {number} [value] */
  function take(op, value) {
    taken.push({ at: Date.now() - 1000000, op, ...(op === "seek" ? { value } : {}) });
    if (m.frozen) return;
    if (op === "play") {
      if (zone().state === "playing" || m.deaf) return;
      if (m.halfClosed && Date.now() - soughtAt < 5000) { m.frozen = true; return; }
      // The second Play arrives during the open, and the zone finishes paused.
      if (opening) { stopOpening(); if (zone().state === "loading") show("paused"); return; }
      opening = [];
      if (m.loading) opening.push(setTimeout(() => show("loading"), 400));
      if (m.givesUp) { m.givesUp--; opening.push(setTimeout(() => { opening = null; show("paused"); }, 2000)); return; }
      opening.push(setTimeout(() => { opening = null; show("playing"); }, m.openMs));
    } else if (op === "pause" || op === "stop") {
      if (m.losePauses) { m.losePauses--; return; }
      stopOpening();
      setTimeout(() => show(op === "pause" ? "paused" : "stopped"), 100);
    } else if (op === "next" || op === "previous") {
      stopOpening();
      if (op === "previous" && m.hangsBack) {
        m.hangsBack = false;
        setTimeout(() => show("loading", 0, { seek_position: null }), 80);
        return;
      }
      song += op === "next" ? 1 : -1;
      setTimeout(() => show("playing", 0), 100);
    } else if (op === "seek" && !m.silentSeek) {
      soughtAt = Date.now();
      setTimeout(() => show(zone().state, value), 100);
    }
  }
  const SEEN = { play: (z) => z.state === "playing" || z.state === "loading", pause: (z) => z.state === "paused", stop: (z) => z.state !== "playing",
    next: (z, b) => z.now_playing.queue_item_id !== b.now_playing.queue_item_id, previous: (z, b) => shows({ kind: "previous" }, look(b), look(z)) };
  const later = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  /** The private protocol's answer: seen, not sent, or sent and not seen in 3 s. */
  async function native(op, value) {
    if (m.notSent !== undefined) {
      if (m.notSent) await later(m.notSent);
      return { notSent: "Native mode's turn didn't come." };
    }
    const before = zone();
    take(op, value);
    if (op === "seek" && (m.silentSeek || m.frozen)) return new Promise(() => { /* the logged seek that nobody answered */ });
    const seen = op === "seek" ? (z) => Math.abs(z.now_playing.seek_position - value) <= 3 : (z) => SEEN[op](z, before);
    for (let waited = 0; waited < WAIT_MS; waited += 100) {
      if (seen(zone())) return { seen: true };
      await later(100);
    }
    return { seen: false, why: "The zone didn't show it within 3 s." };
  }
  const nativeFirst = createNativeFirst({ log: (line) => lines.push(line),
    native: () => ({ command: (id, op) => native(op), seek: (id, s) => native("seek", s) }),
    official: () => ({ control: (id, op, done) => { take(op); done(null); }, seek: (id, how, s, done) => { take("seek", s); if (!m.silentSeek) done(null); } }) });
  owner = createPhoneCommands(nativeFirst, { zones: () => live.map, isPhone: (z) => devices.containsPhone(z), log: (line) => lines.push(line) });

  const routes = {};
  const app = { get() {}, post(p, fn) { routes[p] = fn; } };
  const media = { settings: () => ({ shuffle: false, loop: "disabled" }), transport: owner, applyAccepted() {} };
  mountPhone(app, { devices, zones: () => live.map, media, control: (id, op, done, fix) => owner.control(id, op, (err) => done(err || null), "phone", fix) });
  mountTransport(app, { connected: () => true, zones: () => live.map, outputs: () => ({}), transport: owner });
  function post(p, body) {
    const res = { code: 0, body: null, status(code) { this.code = code; return this; }, json(b) { this.code ||= 200; this.body = b; return this; } };
    routes[p]({ body }, res);
    return res;
  }

  if (o.drift) {
    // The phone was heard 4 s behind where Roon paused, so its Play corrects the position first (song-clock.js).
    const report = (position, state) => devices.observePlayout(DEVICE, { position, buffered: 200000, session: 8, state, link_id: LINK }, { end: 210000, early: false }, live.map);
    show("paused", 8); show("playing", 8);
    report(0, "playing");
    t.mock.timers.tick(110000);
    show("playing", 123);
    report(110322, "playing");
    show("paused", 123);
    t.mock.timers.tick(46);
    report(111157, "paused");
    t.mock.timers.tick(7000);
  } else show(o.state || "paused", o.at ?? 101);
  const from = Date.now() - 1000000;

  return {
    owner, media, taken, lines, zone, show, devices,
    /** The phone's own button, and more of its request. */
    phone: (op, more = {}) => post("/api/phone/control", { device_id: DEVICE, link_id: LINK, op, ...more }),
    /** The page's. */
    web: (command) => post("/api/control", { zone_or_output_id: "phone", command }),
    seekTo: (seconds) => post("/api/seek", { zone_or_output_id: "phone", seconds }),
    /** How many of a command reached Roon, by either way. */
    count: (op) => taken.filter((x) => x.op === op).length,
    ops: () => taken.map((x) => x.op),
    /** Time passes, in steps short enough for each answer to be read. @param {number} ms */
    async pass(ms) {
      for (let left = ms; left > 0; left -= 50) {
        t.mock.timers.tick(Math.min(50, left));
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    },
    at: () => Date.now() - 1000000 - from,
  };
}

module.exports = { createPhoneZone, MANNERS, DEVICE, LINK };
