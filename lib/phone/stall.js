// @ts-check
"use strict";

const resume = require("../zone-resume");
const { controlsFor } = require("./media");
const { SUPERSEDED } = require("./commands");
const WAIT_MS = 10000, EMPTY_WAIT_MS = 500, MIN_BUFFER_GAIN_MS = 1000;

/**
 * Recover only on fresh buffering reports from the current phone. A quiet phone, a paused
 * zone and a gapless transition are never reasons to issue a transport command.
 * @typedef {{ zone: () => any, media: import("./media").PhoneMedia,
 *   control: (id: string, op: string, done: (err: any) => void, why?: import("./commands").Reason) => void }} Recovery
 * @param {Recovery} d @param {() => number} now @param {(line: string) => void} log
 */
function createStallRecovery(d, now, log) {
  /** @type {{ track: string, session: number, at: number, seconds: number, position: number, buffered: number, point: ReturnType<typeof resume.startup> } | null} */
  let waiting = null;
  let retried = "", failed = "", playingSince = -1;

  let emptyRetried = -1;
  /** @param {{ session: number, position: number, state: string, buffered?: number, error?: string } | null} report
   * @param {boolean} empty Verified by the server decoder, never supplied by the phone.
   * @param {boolean} headerStalled The worker received only FLAC metadata for 3 seconds, or 1.5 with audible cache. */
  return function observe(report, empty = false, headerStalled = false, truncated = false) {
    const terminalError = report?.state === "stopped" && !!report?.error;
    if (report?.state !== "buffering" && !terminalError) {
      waiting = null;
      if (report && (playingSince < 0 || report.state !== "playing")) resume.cancel(d.zone());
      if (report?.state === "playing") {
        if (playingSince < 0) playingSince = now();
        if (now() - playingSince >= WAIT_MS) { retried = failed = ""; emptyRetried = -1; }
      } else playingSince = -1;
      return;
    }
    playingSince = -1;
    const zone = d.zone();
    const current = zone?.state === "playing" && controlsFor(zone, d.media);
    if (!current || !zone.zone_id || !zone.now_playing?.three_line?.line1) { waiting = null; return; }
    const { track, seekable } = current;
    if (failed === track) return;
    const { session, position, buffered = position } = report;
    if (position !== 0 || buffered !== 0 || (waiting && waiting.track !== track)) resume.cancel(zone);
    const point = resume.startup(zone, session, now());
    const seconds = point?.seconds ?? zone.now_playing.seek_position;
    // A duplicate report from the discarded stream must not immediately pause its
    // replacement. Retain the normal timeout if Roon never accepts the recovery.
    const discarded = emptyRetried === session && retried === track;
    if (discarded && terminalError) return;
    const stuck = headerStalled && point != null && retried !== track;
    const dry = (empty || stuck) && !discarded && !terminalError && position === 0 && buffered === 0;
    if (!terminalError) {
      if (!waiting || waiting.point !== point || waiting.session !== session || waiting.track !== track ||
          waiting.position !== position || buffered >= waiting.buffered + MIN_BUFFER_GAIN_MS) {
        waiting = { track, session, at: now(), seconds, position, buffered, point };
        return;
      }
      if (now() - waiting.at < (dry || (truncated && !discarded) ? EMPTY_WAIT_MS : WAIT_MS)) return;
    }
    const start = terminalError ? seconds : waiting.seconds;
    waiting = null;
    // Never undo a seek or advance into the next song. Use Roon's track time, since
    // the phone's clock can cover several songs, or start partway through one.
    if (!Number.isFinite(start) || !Number.isFinite(seconds) || Math.abs(start - seconds) > 3) return;
    let dropped = false;
    /** @param {any} err */
    const done = (err) => {
      // A person's command came first and nothing was sent: this song still has its one retry.
      if (err === SUPERSEDED) { dropped = true; if (retried === track) { retried = failed = ""; emptyRetried = -1; } return; }
      if (err) log("Roon refused recovery for session " + session);
    };
    if (retried !== track && seekable && start >= 0 && start < zone.now_playing.length) {
      // A small rewind forces a fresh stream even when the Core is stuck at this position.
      // Stay inside the cached player's two-second alignment tolerance on resume.
      const target = Math.max(0, Math.floor(start) - (dry || point ? 1 : 3));
      if (point) {
        log("session " + session + " unpaused at " + start + "s, live clock " + zone.now_playing.seek_position + "s");
        resume.cancel(zone);
      }
      emptyRetried = truncated || dry || point ? session : -1;
      retried = track;
      const reason = terminalError ? "failed (" + report.error + ")" : stuck ? "received only FLAC metadata" : truncated ? "ended early" : dry ? "decoded no audio" : "stalled for 10s";
      log("session " + session + " " + reason + ", retrying the current song at " + target + "s");
      d.media.transport.seek(zone.zone_id, "absolute", target, done, "stall");
      return !dropped;
    } else {
      failed = track;
      log("session " + session + (terminalError ? " failed again" : " still stalled") + ", pausing to preserve the queue");
      d.control(zone.zone_id, "pause", done, "stall");
    }
  };
}

/** Silence alone proves nothing. The encoder may fail before the decoder closes.
 * @param {any} timeline @param {{failed:boolean,bytes:number}} [stream] */
function emptyStart(timeline, stream) {
  return timeline?.length === 1 && ((timeline[0].done === true && (timeline[0].length === 0 || stream?.bytes === 0)) ||
    (stream?.failed === true && stream.bytes === 0));
}

/** Remaining audio according to the Core, independent of the phone session clock. 0: it shows no position. At the song's
 * end 1, for that is known.
 * @param {any} zone */
function remainingMs(zone) {
  const np = zone?.now_playing;
  return Number.isFinite(np?.length) && Number.isFinite(np?.seek_position) && np.seek_position >= 0
    ? Math.max(1, (np.length - np.seek_position) * 1000) : 0;
}

module.exports = { createStallRecovery, emptyStart, remainingMs };
