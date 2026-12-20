// @ts-check
"use strict";

// Roon advances its queue when the player requests the successor. Keep a
// display-only snapshot just before that request. Never alter the real zone,
// queue, control target or the metadata used to prepare the next recording.
/** @param {any} previous @param {any} zone @param {any} report @param {any} clock @param {number} at */
function observe(previous, zone, report, clock, at) {
  const np = zone?.now_playing;
  const left = clock?.end - report.position;
  if (!np || !(left > 0 && left <= 25000) || !["playing", "buffering", "paused"].includes(report.state)) return null;
  const same = previous?.session === report.session && previous.end === clock.end && previous.zone === zone.zone_id;
  const hold = same && (clock.early || left <= 15000);
  const song = hold ? previous.song : { ...np, three_line: { ...np.three_line } };
  return { song, session: report.session, zone: zone.zone_id, end: clock.end, at, left,
    advancing: report.state === "playing" ? Math.max(0, (Number.isFinite(report.buffered) ? report.buffered : clock.end) - report.position) : 0 };
}

/** @param {any} sample @param {any} zone @param {number} now */
function audible(sample, zone, now) {
  if (!sample || sample.zone !== zone?.zone_id || !zone?.now_playing || zone.state === "stopped") return null;
  const age = now - sample.at;
  if (age < 0 || age > 25000) return null;
  // A phone can miss multiple reports while a mobile connection stalls.
  // Extrapolate only through audio it already had, never through a pause.
  const left = sample.left - Math.min(age, sample.advancing);
  if (left <= 0 || left > 15500) return null;
  const old = sample.song, current = zone.now_playing;
  if (!(old.length > 0) || !old.three_line.line1) return null;
  if (current.three_line?.line1 === old.three_line.line1 && current.three_line?.line2 === old.three_line.line2 &&
      current.three_line?.line3 === old.three_line.line3 && current.queue_item_id === old.queue_item_id) return null;
  return { session: sample.session, end: sample.end, song: { ...old, seek_position: Math.max(0, old.length - left / 1000) } };
}

module.exports = { observe, audible };
