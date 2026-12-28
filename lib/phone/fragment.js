// @ts-check
"use strict";

const { controlsFor } = require("./media");

/** @param {any} sess @param {(message:string)=>void} note */
function checkFirstStream(sess, note) {
  const meta = sess.meta[0];
  if (sess.meta.length !== 1 || !meta.remaining || meta.endSent || meta.truncated) return;
  const first = sess.timeline()[0];
  if (first?.done && first.length < 10000 && meta.remaining > first.length + 15000) {
    meta.truncated = true;
    note("holding short first stream in session " + sess.n + ": Core expects " + meta.remaining + " ms more");
  }
}

/** Reserve the current stream only for the short stop/start burst of a recovery seek.
 * @param {any} s @param {number} session @param {number} now */
function arm(s, session, now) {
  const sess = s.current, phone = s.device;
  if (!sess || sess.n !== session || phone.session !== session || phone.state !== "playing" ||
      s.pending || sess.ending || sess.failed || sess.meta.length !== 1 || !sess.segmentOk(0)) return null;
  const meta = sess.meta[0], row = sess.timeline()[0];
  if (!meta.truncated || meta.repair || meta.replacement || row.length < 2000 ||
      row.length - phone.position - (now - phone.at) < 1200) return null;
  const target = Math.floor(row.length / 1000);
  meta.repair = { until: now + 1200, stops: 3, trim: row.length - target * 1000 };
  return target;
}

/** @param {any} sess @param {number} now */
function repairFor(sess, now) {
  const repair = sess?.meta[0]?.repair;
  return repair && !repair.used && now < repair.until ? repair : null;
}

/** Only a fresh start has a known track origin. Never guess after a mid-song seek.
 * @param {any} zone @param {any} media @param {any} report */
function candidate(zone, media, report) {
  if (!media || report?.state !== "playing" || zone?.state !== "playing" || !zone.zone_id ||
      report.position > 1500 || !(report.buffered > report.position)) return null;
  const controls = controlsFor(zone, media);
  const at = zone.now_playing?.seek_position;
  return controls?.seekable && Number.isFinite(at) && at >= 0 && at <= 1 &&
    Math.abs(at * 1000 - report.position) <= 1000 ? controls.track : null;
}

/** @param {any} zone @param {any} media @param {any} report @param {string|null} track
 * @param {number|null} target @param {(line:string)=>void} log */
function seek(zone, media, report, track, target, log) {
  if (!track || target == null || candidate(zone, media, report) !== track) return false;
  log("preloading continuation of session " + report.session + " at " + target + "s");
  media.transport.seek(zone.zone_id, "absolute", target, (/** @type {any} */ err) => {
    if (err) log("continuation refused, retaining stall recovery");
  }, "fragment");
  return true;
}

module.exports = { checkFirstStream, arm, repairFor, candidate, seek };
