// @ts-check
"use strict";

const { controlsFor } = require("./media");

/** A first stream shorter than this may be a song cut off. The longest cut-off one logged was 15.5 s (2026-12-29). */
const SHORT_MS = 60000;
/** Roon has shown a position within 2 s of the sound. After this much of a short stream it is not going to. */
const UNTOLD_MS = 10000;

/** @param {any} sess @param {(message:string)=>void} note */
function checkFirstStream(sess, note) {
  const meta = sess.meta[0];
  if (sess.meta.length !== 1 || !meta.remaining || meta.endSent || meta.repair) return;
  const first = sess.timeline()[0];
  const cut = !!first?.done && first.length < SHORT_MS && meta.remaining > first.length + 15000;
  if (cut === !!meta.truncated) return;
  // What is left can first be told of the song before this one: taken back when Roon's next answer fits.
  meta.truncated = cut;
  note(cut ? "holding short first stream in session " + sess.n + ": Core expects " + meta.remaining + " ms more"
    : "session " + sess.n + " is a short song after all: Core expects " + meta.remaining + " ms more");
}

/** The app says 0 while Roon shows no position: how much of the song is left is not known yet, so its end can't be told from a cut. An early STMu then skips
 * the rest of the song (the owner's phone, 2026-12-29). @param {any} sess @param {number} index @param {number} played */
function untold(sess, index, played) {
  return index === 0 && sess.meta.length === 1 && sess.meta[0].remaining === 0 && played < UNTOLD_MS &&
    sess.timeline()[0].length < SHORT_MS;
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

module.exports = { checkFirstStream, untold, arm, repairFor, candidate, seek };
