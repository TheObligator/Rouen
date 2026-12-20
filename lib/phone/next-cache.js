// @ts-check
"use strict";

/** Only a confirmed segment boundary can identify the next audio. Never infer
 * it from rounded song times. A separate preload starts its own clock at zero.
 * @param {any} player @param {any} report @param {boolean} [legacy] */
function nextBoundary(player, report, legacy = false) {
  if (!player || player.session !== report.session || report.state !== "playing" ||
      !Number.isFinite(report.position) || !Number.isFinite(report.buffered) ||
      !Array.isArray(player.timeline)) return null;
  const rows = player.timeline;
  const i = rows.findIndex((/** @type {any} */ row) =>
    row.start <= report.position && row.start + row.length > report.position);
  const row = rows[i];
  // The pinned t29 worker reports decoded lengths and done, without ok.
  // Require a real, contiguous successor and reject any explicit failure.
  const usable = (/** @type {any} */ segment) =>
    segment.ok === true || (legacy && segment.ok === undefined);
  if (!row?.done || !usable(row) || !Number.isFinite(row.length) || row.length <= 0) return null;
  const boundary = Math.round(row.start + row.length);
  if (boundary - report.position > 25000) return null;
  const short = report.buffered < boundary - 100;
  if (short && report.timing !== true) return null;
  const timing = short ? { timingOnly: true } : {};
  const next = rows[i + 1];
  if (next) {
    if (Math.round(next.start) !== boundary || !(next.length > 0) || (next.done && !usable(next))) return null;
    return { session: report.session, start: boundary, boundary, ...timing };
  }
  return Number.isInteger(player.pending) && player.pending > 0 && player.pending !== report.session ?
    { session: player.pending, start: 0, boundary, ...timing } : null;
}

module.exports = { nextBoundary };
