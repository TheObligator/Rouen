// @ts-check
"use strict";
/*
 * session.js — one continuous stream to a phone, a "session" (dev/design/android-app.md §4.9, v1.9.72-t5): Roon's
 * streams, one after another, made into one Ogg Opus stream (256 kbps VBR, 48 kHz, the default) or one FLAC stream at
 * the source's rate (lossless, Mandarin's option), from Roon's first stream to its next stop.
 *
 * Each of Roon's streams is a segment: its FLAC is decoded by its own ffmpeg as it arrives (Opus: resampled by soxr to
 * 48 kHz float; lossless: at its own rate, 16 or 32-bit) and its sound fed, in order, into one encoder, so the session
 * has no gap where Roon's streams meet. A segment's place in the session (its start and length, in ms) comes from the
 * sound it decoded, which is what maps the phone's position back onto Roon's streams (player.js).
 *
 * The encoder's output is kept in a file, sent to the phone as it grows (pipeTo). A segment decoded ahead of its turn
 * waits: its ffmpeg is held, so it stops reading, so Roon's stream is held too.
 *
 * How fast Roon's sound comes (v2.0.1-t1, for the trail): from a segment's turn, how much sound it has decoded against
 * the time since (pace), and, once it is all decoded, how much sound it had (onDone). A held segment is not timed: it
 * is held on purpose.
 */
const fs = require("fs");

/** Opus's input: 48 kHz, stereo, 32-bit float. */
const OPUS_FRAME = 8, OPUS_RATE = 48000;

/** Sound's length in ms. @param {number} bytes @param {number} rate @param {number} frame */
const msOf = (bytes, rate, frame) => (bytes / frame / rate) * 1000;

/** A complete FLAC metadata chain with no frame, even a partial one.
 * @param {Buffer} data */
function metadataOnly(data) {
  if (data.length < 42 || data.toString("latin1", 0, 4) !== "fLaC" ||
      (data[4] & 127) !== 0 || data.readUIntBE(5, 3) !== 34) return false;
  for (let i = 4; i + 4 <= data.length;) {
    const last = data[i] & 128;
    i += 4 + data.readUIntBE(i + 1, 3);
    if (last) return i === data.length;
  }
  return false;
}

/**
 * @typedef {object} SessionDeps
 * @property {string} ffmpeg
 * @property {Function} [spawn]
 * @property {typeof fs} [fs]
 * @property {() => number} [now]
 * @property {(ms: number) => void} [firstOutput]
 */

/**
 * @param {SessionDeps} deps
 * @param {{ n: number, quality: "opus" | "lossless", file: string, rate?: number, bits?: number }} o
 *   rate and bits: lossless only, the source's (from its STREAMINFO)
 */
function createSession(deps, o) {
  const spawn = deps.spawn || require("child_process").spawn;
  const fsx = deps.fs || fs;
  const now = deps.now || Date.now;
  const lossless = o.quality === "lossless";
  const rate = lossless ? (o.rate || 44100) : OPUS_RATE;
  const wide = lossless && (o.bits || 16) > 16;
  const frame = lossless ? (wide ? 8 : 4) : OPUS_FRAME;
  const pcm = lossless ? (wide ? "s32le" : "s16le") : "f32le";

  /** @type {Array<any>} */
  const segments = [];
  let active = 0, ended = false, closed = false, finished = false, written = 0, opened = false;
  const born = now();
  // A failed Roon unpause can leave the socket open after the FLAC header.
  // Stop inspecting on the first frame or if metadata exceeds this small bound.
  let header = /** @type {Buffer | null} */ (Buffer.alloc(0)), lastInput = born;
  let failed = false;
  const io = { reads: 0, readMs: 0, slowestMs: 0, backlogBytes: 0, firstMs: -1 };
  let produced = 0;
  // Serve the immutable start straight from memory while the write completes. Reconnects and the
  // transition to file reads share one cursor, even under backpressure.
  const rejoin = require("./rejoin").createIndex(lossless);
  let memory = 0;
  const visible = () => Math.max(written,memory);
  const prefix = Buffer.allocUnsafe(128 * 1024);
  /** @type {Set<() => void>} */
  const growers = new Set();
  /** @type {Set<() => void>} */
  const readers = new Set();
  const out = fsx.createWriteStream(o.file);
  // The file is opened in the background: a reader that came first waits for it (read before, it is not there yet,
  // and the read's ENOENT ended the reader with nothing: v1.9.72-t9).
  out.once("open", () => { opened = true; grew(); });

  const encArgs = lossless
    ? ["-hide_banner", "-nostdin", "-loglevel", "error", "-f", pcm, "-ar", String(rate), "-ac", "2", "-i", "pipe:0",
      "-c:a", "flac", "-sample_fmt", wide ? "s32" : "s16", ...(wide ? ["-bits_per_raw_sample", "24"] : []), "-f", "flac", "-flush_packets", "1", "pipe:1"]
    : ["-hide_banner", "-nostdin", "-loglevel", "error", "-f", pcm, "-ar", String(OPUS_RATE), "-ac", "2", "-probesize", "32", "-analyzeduration", "1", "-i", "pipe:0",
      "-c:a", "libopus", "-b:a", "256k", "-vbr", "on", "-f", "ogg", "-page_duration", "100000", "-flush_packets", "1", "pipe:1"];
  const enc = spawn(deps.ffmpeg, encArgs, { stdio: ["pipe", "pipe", "ignore"] });
  enc.on("error", () => { /* no ffmpeg: nothing is made; close() and the phone's empty stream say the rest */ });
  enc.stdin.on("error", () => { /* the encoder gone (closed, or failed): what was made stays sent */ });
  enc.stdout.on("data", (/** @type {Buffer} */ b) => {
    if (closed) return;
    produced += b.length;
    io.backlogBytes = Math.max(io.backlogBytes, produced - written);
    if (!memory) io.firstMs = now() - born;
    rejoin.add(b);
    if (memory < prefix.length) {
      if (!memory) deps.firstOutput?.(now() - born);
      memory += b.copy(prefix,memory);
      grew();
    }
    if (!out.write(b, (err) => {
      if (err) return; // The stream's error event stops all readers.
      written += b.length;
      grew();
    })) {
      enc.stdout.pause();
      out.once("drain", () => enc.stdout.resume());
    }
  });
  enc.on("close", (/** @type {number | null} */ code, /** @type {NodeJS.Signals | null} */ signal) => {
    if (closed) return;
    const clean = ended && (code === 0 || code == null) && !signal;
    if (!clean) {
      failed = true;
      for (const stop of readers) stop();
      grew();
      return;
    }
    out.end(() => { finished = true; grew(); });
  });

  function grew() { const waiting = [...growers]; growers.clear(); for (const f of waiting) f(); }

  /** The decoder's arguments: Roon's FLAC in, the encoder's sound out. */
  const decArgs = () => (lossless
    ? ["-hide_banner", "-loglevel", "error", "-f", "flac", "-i", "pipe:0", "-ac", "2", "-f", pcm, "pipe:1"]
    : ["-hide_banner", "-loglevel", "error", "-f", "flac", "-i", "pipe:0",
      "-af", "aresample=resampler=soxr:precision=28:osr=" + OPUS_RATE, "-ac", "2", "-f", pcm, "pipe:1"]);

  /** A segment's turn begins: timed from now, from the sound it holds already. @param {any} seg */
  function turn(seg) {
    if (seg.turnAt == null) { seg.turnAt = now(); seg.turnPcm = seg.pcm; }
  }

  /** The next segment's turn: its held sound flows into the encoder. */
  function next() {
    while (active < segments.length && segments[active].decoded) active++;
    if (active < segments.length) { turn(segments[active]); segments[active].dec.stdout.resume(); }
    else if (ended && !closed) enc.stdin.end();
  }

  const api = {
    get n() { return o.n; },
    get quality() { return o.quality; },
    get rate() { return rate; },
    get bits() { return lossless ? (wide ? 24 : 16) : null; },
    get closed() { return closed; },
    get ending() { return ended; },
    get finished() { return finished; },
    get failed() { return failed; },
    headerStalled(cached = false) {
      const first = segments[0];
      return !closed && !ended && !failed && segments.length === 1 && !first.input && !first.decoded &&
        first.pcm === 0 && produced === 0 && header !== null && now() - lastInput >= (cached ? 1500 : 3000) && metadataOnly(header);
    },
    get bytes() { return visible(); },
    get io() { return { ...io, bytes: visible(), prefixBytes: memory, readers: readers.size }; },
    /** @param {number} index */
    segmentOk(index) { return !!segments[index]?.ok; },
    /** True when Roon finished sending the segment cleanly and its decoder has not failed. @param {number} index */
    segmentClean(index) {
      const seg = segments[index];
      return !!seg && seg.inputOk && (!seg.decoded || seg.ok);
    },
    rejoin,
    /**
     * A new segment (one of Roon's streams). feed() gives it Roon's FLAC; false means "hold the stream": onDrain says
     * when to go on. onDone hears, once it is all decoded (not when the session is closed first), its sound in ms and
     * the ms from its turn to then (null: it was all decoded before its turn).
     * @param {() => void} onDrain
     * @param {(d: { index: number, soundMs: number, turnMs: number | null }) => void} [onDone]
     */
    add(onDrain, onDone, trimMs = 0) {
      // Roon seeks to whole seconds. Drop the overlap at a PCM frame boundary.
      let skip = Math.round(trimMs * rate / 1000) * frame;
      const seg = { index: segments.length, pcm: 0, input: false, inputOk: false, decoded: false, ok: false,
        dec: /** @type {any} */ (null), turnAt: /** @type {number | null} */ (null), turnPcm: 0 };
      const dec = spawn(deps.ffmpeg, decArgs(), { stdio: ["pipe", "pipe", "ignore"] });
      seg.dec = dec;
      dec.on("error", () => { onDrain(); /* no ffmpeg: release paused source stream and move on */ });
      dec.stdin.on("error", () => { onDrain(); /* decoder gone: release paused source stream, drop tail */ });
      dec.stdin.on("drain", onDrain);
      dec.stdout.on("data", (/** @type {Buffer} */ b) => {
        if (skip) {
          const drop = Math.min(skip, b.length);
          skip -= drop;
          if (drop === b.length) return;
          b = b.subarray(drop);
        }
        seg.pcm += b.length;
        if (closed) return;
        if (!enc.stdin.write(b)) { dec.stdout.pause(); enc.stdin.once("drain", () => dec.stdout.resume()); }
      });
      dec.on("close", (/** @type {number | null} */ code, /** @type {NodeJS.Signals | null} */ signal) => {
        seg.decoded = true;
        seg.ok = !closed && seg.inputOk && (code === 0 || code == null) && !signal;
        onDrain();
        if (onDone && !closed) onDone({ index: seg.index, soundMs: msOf(seg.pcm, rate, frame), turnMs: seg.turnAt == null ? null : now() - seg.turnAt });
        if (!closed && seg.inputOk && !seg.ok && seg.index === active) {
          failed = true;
          for (const stop of readers) stop();
          grew();
          return;
        }
        next();
      });
      if (segments.length > active) dec.stdout.pause();   // not its turn yet
      else turn(seg);
      segments.push(seg);
      return {
        index: seg.index,
        /** @param {Buffer} chunk */
        feed: (chunk) => {
          if (closed) return true;
          if (header && chunk.length) {
            lastInput = now();
            header = seg.index || header.length + chunk.length > 4096 || metadataOnly(header)
              ? null : Buffer.concat([header, chunk]);
          }
          return dec.stdin.write(chunk);
        },
        /** @param {boolean} [ok] */
        end: (ok = true) => { seg.input = true; seg.inputOk = ok; dec.stdin.end(); },
      };
    },
    /** No more segments: the session ends when the last is in. */
    end() { ended = true; next(); },
    /** Stop everything; the file is the caller's to remove. */
    close() {
      if (closed) return;
      closed = true;
      for (const s of segments) if (!s.decoded) s.dec.kill("SIGKILL");
      enc.stdin.end();
      enc.kill("SIGKILL");
      for (const stop of readers) stop();
      grew();
    },
    /**
     * How fast the segment whose turn it is comes: the sound it decoded since its turn, and the ms since (null when
     * every segment so far is decoded, or the session is closed).
     * @returns {{ index: number, soundMs: number, wallMs: number } | null}
     */
    pace() {
      const seg = segments[active];
      if (closed || !seg || seg.decoded || seg.turnAt == null) return null;
      return { index: seg.index, soundMs: msOf(seg.pcm - seg.turnPcm, rate, frame), wallMs: now() - seg.turnAt };
    },
    /** Where each segment sits in the session, in ms, and whether all of it is known. */
    timeline() {
      let at = 0;
      return segments.map((s) => {
        const len = msOf(s.pcm, rate, frame);
        const row = { index: s.index, start: at, length: len, done: s.decoded };
        at += len;
        return row;
      });
    },
    /**
     * Send the session to a reader as it is made, from a visible byte position, until it is finished or the reader goes. [done] hears,
     * once, how it ended (v1.9.72-t17, for the trail): how much was sent, and why — "all sent", "the session was
     * stopped", "the phone left" or "the file could not be read".
     * @param {{ write: (b: Buffer) => boolean, end: () => void, destroy?: () => void, once: Function, on: Function }} res
     * @param {(e: { sent: number, why: string }) => void} [done]
     * @param {number} [offset]  First byte still needed by this reader.
     */
    pipeTo(res, done, offset = 0) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > visible()) throw new RangeError("Invalid audio offset");
      let sent = 0, gone = false, reading = false;
      /** @type {import("node:fs/promises").FileHandle | undefined} */
      let file;
      /** @param {string} why */
      function over(why) {
        if (gone) return;
        gone = true;
        growers.delete(pump);
        readers.delete(stop);
        if (file) file.close().catch(() => { /* already ending, no further reads */ });
        if (done) done({ sent, why });
        if (why === "the file could not be read" && typeof res.destroy === "function") res.destroy();
        else if (why !== "the phone left") res.end();
      }
      function stop() { over(failed ? "the file could not be read" : "the session was stopped"); }
      readers.add(stop);
      res.on("close", () => over("the phone left"));
      // Each phone owns one descriptor and cursor. Beyond memory only committed ranges are
      // readable, even when the encoder exits before the disk catches up.
      async function pump() {
        if (gone || reading) return;
        if (failed) return over("the file could not be read");
        if (closed) return over("the session was stopped");
        if ((!opened && !memory) || offset + sent === visible()) {
          if (finished) return over("all sent");
          growers.add(pump);
          return;
        }
        reading = true;
        try {
          const pos = offset + sent;
          if (pos < prefix.length) {
            const chunk = prefix.subarray(pos, memory);
            sent += chunk.length;
            reading = false;
            if (res.write(chunk)) pump();
            else res.once("drain", pump);
            return;
          }
          if (!file) file = await fsx.promises.open(o.file, "r");
          if (gone) { await file.close(); return; }
          const buffer = Buffer.allocUnsafe(Math.min(written - offset - sent, 65536));
          const began = performance.now();
          const { bytesRead } = await file.read(buffer, 0, buffer.length, offset + sent);
          const elapsed = performance.now() - began;
          io.reads++;
          io.readMs += elapsed;
          io.slowestMs = Math.max(io.slowestMs, elapsed);
          if (gone) return;
          if (!bytesRead) return over("the file could not be read");
          sent += bytesRead;
          reading = false;
          if (!res.write(buffer.subarray(0, bytesRead))) res.once("drain", pump);
          else pump();
        } catch (e) { over("the file could not be read"); }
      }
      pump();
    },
  };
  out.on("error", () => { failed = true; grew(); api.close(); });
  return api;
}

module.exports = { createSession, OPUS_RATE };
