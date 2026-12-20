// @ts-check
"use strict";

// Only the zone subscription can supply a song origin. A session can span many
// tracks, so its raw phone position is never itself a song position.
/** @typedef {{ origin: number, at: number, invalid?: boolean, pausedAt?: number,
 *   sample?: { session: number, link: string, state: string, position: number, reserve: number, at: number } }} Clock */
/** @type {WeakMap<object, Clock>} */
const clocks = new WeakMap();
const FRESH_MS = 6000;

/** Called only on a corroborated pause -> play for the same song and output.
 * @param {any} zone @param {number} seconds @param {number} at */
function start(zone, seconds, at) {
  clocks.set(zone, { origin: Math.round(seconds * 1000), at });
}

/** The official and merged zone are replaced independently. Never modify either.
 * @param {any} from @param {any} to @param {boolean} [merged] */
function link(from, to, merged = false) {
  const clock = clocks.get(from);
  if (!clock || clock.invalid) return;
  // A merged native snapshot can lag the official pause by one debounce
  // interval. Still collect the final report against the same clock.
  if (merged && from.state === "paused" && to.state === "playing") {
    clocks.set(to, clock);
    return;
  }
  if (from.state !== to.state && to.state !== "paused") return;
  if (to.state === "paused") {
    if (!clock.sample || (from.state === "playing" && Date.now() - clock.sample.at > FRESH_MS)) return;
    clock.pausedAt ??= to.now_playing.seek_position;
    if (clock.pausedAt !== to.now_playing.seek_position) return;
  }
  clocks.set(to, clock);
}

/** @param {any} zone */
function clear(zone) {
  const clock = clocks.get(zone);
  if (clock) clock.invalid = true;
}

/** Only accept current worker reports. Never bind a replay partway through another stream.
 * @param {any} zone @param {any} report @param {any} playout @param {number} now */
function observe(zone, report, playout, now) {
  const clock = clocks.get(zone);
  if (!clock || clock.invalid || !playout || !report.link_id) return;
  const { session, position, state, link_id: owner } = report;
  const last = clock.sample;
  if (playout.early || (last && (last.session !== session || last.link !== owner || position < last.position))) {
    clear(zone);
    return;
  }
  if (!last && (state !== "playing" || position > 2000 || now - clock.at > FRESH_MS ||
      zone.state !== "playing" || Math.abs(zone.now_playing.seek_position * 1000 - clock.origin - position) > 3000)) return;
  if (!["playing", "paused", "buffering"].includes(state)) return;
  const reserve = Number.isFinite(report.buffered) ? Math.max(0, report.buffered - position) : 0;
  clock.sample = { session, link: owner, position, state, reserve, at: now };
}

/** @param {any} zone @param {number} [now] */
function read(zone, now = Date.now()) {
  const clock = clocks.get(zone);
  const s = clock?.sample;
  if (!clock || clock.invalid || !s || !zone.now_playing) return null;
  const age = now - s.at, paused = zone.state === "paused" && s.state === "paused";
  const seconds = zone.now_playing.seek_position;
  if (!Number.isFinite(seconds) || age < 0 || (!paused && age > FRESH_MS)) return null;
  if (paused && age > 86400000) return null;
  if (zone.state === "paused" && clock.pausedAt !== seconds) { clear(zone); return null; }
  const extra = s.state === "playing" && zone.state === "playing" ? Math.min(age, s.reserve) : 0;
  const position = clock.origin + s.position + extra;
  if (position >= zone.now_playing.length * 1000 || Math.abs(seconds * 1000 - position) > FRESH_MS) return null;
  return { position, origin: clock.origin, session: s.session, elapsed: s.position, link: s.link, paused, age };
}

/** @param {any} zone */
function seconds(zone) {
  const current = read(zone);
  return current ? current.position / 1000 : zone?.now_playing?.seek_position;
}

/** Roon normally holds a paused stream for five seconds. Leave a warm
 * decoder alone. Correct only bounded drift on an explicit cold Play.
 * @param {any} zone @param {string} owner */
function resumeTarget(zone, owner) {
  const sample = read(zone);
  if (!sample?.paused || sample.link !== owner || !zone.is_seek_allowed || sample.age < FRESH_MS ||
      Math.abs(zone.now_playing.seek_position * 1000 - sample.position) < 2000) return null;
  return Math.floor(sample.position / 1000);
}

/** Keep session milliseconds intact for rejoin and expose song time separately.
 * @param {any[]} phones @param {any} devices @param {any} zones */
function annotate(phones, devices, zones) {
  for (const phone of phones) {
    const device = phone.player?.device;
    if (!device || !phone.online) continue;
    const zone = devices.zoneFor(phone.device_id, zones);
    const sample = read(zone);
    if (sample && sample.session === device.session && sample.elapsed === device.position &&
        !devices.superseded(phone.device_id, sample.link)) {
      phone.player.song_clock = { session: sample.session, origin_ms: sample.origin,
        position_ms: sample.origin + sample.elapsed, roon_ms: Math.round(zone.now_playing.seek_position * 1000) };
    }
  }
}

module.exports = { start, link, clear, observe, seconds, resumeTarget, annotate };
