// @ts-check
"use strict";

const { controlsFor } = require("./media");
const WAIT_MS = 10000, MIN_BUFFER_GAIN_MS = 1000;

/**
 * Recover only on fresh buffering reports from the current phone. A quiet phone, a paused
 * zone and a gapless transition are never reasons to issue a transport command.
 * @typedef {{ zone: () => any, media: import("./media").PhoneMedia,
 *   control: (id: string, op: string, done: (err: any) => void) => void }} Recovery
 * @param {Recovery} d @param {() => number} now @param {(line: string) => void} log
 */
function createStallRecovery(d, now, log) {
  /** @type {{ track: string, session: number, at: number, seconds: number, position: number, buffered: number } | null} */
  let waiting = null;
  let retried = "", failed = "", playingSince = -1;

  /** @param {{ session: number, position: number, state: string, buffered?: number, error?: string } | null} report */
  return function observe(report) {
    const terminalError = report?.state === "stopped" && !!report?.error;
    if (report?.state !== "buffering" && !terminalError) {
      waiting = null;
      if (report?.state === "playing") {
        if (playingSince < 0) playingSince = now();
        if (now() - playingSince >= WAIT_MS) retried = failed = "";
      } else playingSince = -1;
      return;
    }
    playingSince = -1;
    const zone = d.zone();
    const current = zone?.state === "playing" && controlsFor(zone, d.media);
    if (!current || !zone.zone_id || !zone.now_playing?.three_line?.line1) { waiting = null; return; }
    const { track, seekable } = current;
    if (failed === track) return;
    const seconds = zone.now_playing.seek_position;
    const { session, position, buffered = position } = report;
    if (!terminalError) {
      if (!waiting || waiting.session !== session || waiting.track !== track ||
          waiting.position !== position || buffered >= waiting.buffered + MIN_BUFFER_GAIN_MS) {
        waiting = { track, session, at: now(), seconds, position, buffered };
        return;
      }
      if (now() - waiting.at < WAIT_MS) return;
    }
    const start = terminalError ? seconds : waiting.seconds;
    waiting = null;
    // Never undo a seek or advance into the next song. Use Roon's track time, since
    // the phone's clock can cover several songs, or start partway through one.
    if (!Number.isFinite(start) || !Number.isFinite(seconds) || Math.abs(start - seconds) > 3) return;
    /** @param {any} err */
    const done = (err) => { if (err) log("Roon refused recovery for session " + session); };
    if (retried !== track && seekable && start >= 0 && start < zone.now_playing.length) {
      // A small rewind forces a fresh stream even when the Core is stuck at this position.
      const target = Math.max(0, Math.floor(start) - 3);
      retried = track;
      log("session " + session + (terminalError ? " failed (" + report.error + ")" : " stalled for 10s") + ", retrying the current song at " + target + "s");
      d.media.transport.seek(zone.zone_id, "absolute", target, done);
    } else {
      failed = track;
      log("session " + session + (terminalError ? " failed again" : " still stalled") + ", pausing to preserve the queue");
      d.control(zone.zone_id, "pause", done);
    }
  };
}

module.exports = { createStallRecovery };
