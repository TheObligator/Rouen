// @ts-check
"use strict";

const songClock = require("./phone/song-clock");

// The SDK mutates seek_position on ticks. Keep the confirmed unpause separate
// from both live clocks, without adding anything to the public zone object.
/** @typedef {{ seconds: number, at: number, session?: number, cancelled?: boolean }} Point */
/** @type {WeakMap<object, Point>} */
const points = new WeakMap();

/** @param {any} a @param {any} b */
function same(a, b) {
  const x = a?.now_playing, y = b?.now_playing;
  const l = x?.three_line, r = y?.three_line;
  return !!l?.line1 && l.line1 === r?.line1 && l.line2 === r.line2 && l.line3 === r.line3 &&
    x.length === y.length && (x.queue_item_id == null || y.queue_item_id == null || x.queue_item_id === y.queue_item_id) &&
    a.zone_id === b.zone_id && a.outputs?.length === 1 && b.outputs?.length === 1 &&
    !!a.outputs[0].output_id && a.outputs[0].output_id === b.outputs[0].output_id;
}

/** Only a full playing update corroborated by the previous pause establishes a point.
 * @param {any} previous @param {any} zone @param {number} at */
function changed(previous, zone, at) {
  const seconds = zone.now_playing?.seek_position;
  const prior = points.get(previous);
  points.delete(zone);
  if (!same(previous, zone)) return;
  songClock.link(previous, zone);
  if (zone.state !== "playing" || !Number.isFinite(seconds) || seconds < 0 || seconds >= zone.now_playing.length) return;
  if (previous.state === "paused" && Number.isFinite(previous.now_playing.seek_position) &&
      Math.abs(previous.now_playing.seek_position - seconds) <= 2) {
    songClock.start(zone, seconds, at);
    if (seconds > 3) points.set(zone, { seconds, at });
  } else if (prior && Math.abs(prior.seconds - seconds) <= 2) points.set(zone, prior);
}

/** A merge creates a new object on every tick. Share the same single-use point.
 * @param {any} official @param {any} zone */
function link(official, zone) {
  const point = points.get(official);
  if (official === zone || !same(official, zone)) return;
  songClock.link(official, zone, true);
  if (point && zone.state === "playing") points.set(zone, point);
}

/** @param {any} zone */
function cancel(zone) {
  const point = points.get(zone);
  if (point) point.cancelled = true;
}

/** @param {any} zone @param {number} session @param {number} now */
function startup(zone, session, now) {
  const point = points.get(zone);
  if (!point || point.cancelled) return null;
  const clock = zone.now_playing.seek_position;
  if (now < point.at || now - point.at > 20000 || (point.session != null && point.session !== session) ||
      !Number.isFinite(clock) || clock < 0 || (clock > 3 && Math.abs(clock - point.seconds) > 3)) {
    cancel(zone);
    return null;
  }
  point.session = session;
  return point;
}

module.exports = { changed, link, cancel, startup };
