// @ts-check
"use strict";
/*
 * player.js — a phone's Roon zone (dev/design/android-app.md §4.9, v1.9.72-t5): one Squeezebox player inside Rouen
 * for each phone, made from what the probe (lib/squeeze, 1.9.72-t1 to t4) found on the owner's Core.
 *
 *   Roon → this player:  strm s brings a stream (FLAC); it goes into the phone's session (session.js), and the phone
 *                        is told to open the session (devices.js sends the command). p, u, q and audg become the phone's
 *                        pause, play, stop and volume.
 *   the phone → Roon:    the phone reports where it is in its session; that place, mapped onto Roon's streams, is what
 *                        the player tells Roon: STMt's elapsed, STMs as the phone enters a stream, STMd 30 s and the
 *                        early STMu 15 s before a stream's sound runs out (so Roon's next stream comes in time and
 *                        joins the session with no gap), and STMu when the phone has played everything.
 *
 * Learnt from the probe: Roon names the zone from the ModelName; it sends a stream's sound far faster than it plays;
 * it starts its next stream only on STMu; the stops it sends right after an early STMu are on its way to that
 * stream and are not obeyed; between the early STMu and the next STMs, elapsed is 0 (or Roon's seek bar reads the old
 * stream's time against the new track).
 *
 * How fast Roon's sound comes, in the trail (v2.0.1-t1; the owner's stutter log of 2026-11-03 had streams of 458 KB in
 * 14 s and of 23 KB, all sent): a stream coming slower than it plays, said once, and each stream's sound once it is
 * all in, with a short one said to be short and why its stream ended.
 */
const net = require("net");
const fs = require("fs");
const path = require("path");
const fragment = require("./fragment");
const crypto = require("crypto");
const P = require("../squeeze/slimproto");
const { openStream } = require("../squeeze/stream");
const { createStallRecovery, emptyStart } = require("./stall");
const { createSession } = require("./session");

const PORT = 3483, RECONNECT_MS = 3000, BEAT_MS = 1000, TICK_MS = 250, SILENT_MS = 35000;
/** STMd and the early STMu, this long before a stream's sound runs out (§4.1). */
const LEAD_MS = 30000, EARLY_MS = 15000, EARLY_STOP_MS = 6000, FRESH_REPORT_MS = 6000;
// A queue refill can add a third flush to the initial pair (observed at 707 ms).
const EXTRA_FLUSH_MS = 1250;
const TAIL_MS = 2000, FINAL_FLUSH_MS = 500, NEXT_WAIT_MS = 1500;
const BUFFER = 2 * 1024 * 1024, OUTPUT = 3528000;
/** A stream is timed for this long from its turn before it can be called slow; one with less sound than this is short. */
const SLOW_AFTER_MS = 10000, SHORT_MS = 10000;
/** Why Roon's stream ended, for a short one: DSCO's reason (lib/squeeze/stream.js). */
const ENDED = ["Roon ended it early, or it was empty", "Roon moved on from it", "Roon's stream broke off", "Roon's stream never came"];
/** How many lines the trail keeps. */
const TRAIL = 400;

/** The player's MAC: 02 (locally administered) and the first five bytes of the device id's SHA-256. @param {string} id */
const macOf = (id) => Buffer.concat([Buffer.from([0x02]), crypto.createHash("sha256").update(id).digest().subarray(0, 5)]);

/** The zone's name as Roon will show it: Roon takes the ModelName (§4.9). @param {string} name */
const zoneName = (name) => "Rouen " + (String(name || "phone").replace(/[,=\0\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) || "phone");

/** @param {string} name @param {string} version */
const capsOf = (name, version) => "Model=squeezelite,AccuratePlayPoints=1,HasDigitalOut=1,HasPolarityInversion=1," +
  "Firmware=v" + version + "-rouen,ModelName=" + zoneName(name) + ",MaxSampleRate=192000,flc";

/**
 * @typedef {object} PlayerDeps
 * @property {string} dir  where the device's sessions are kept
 * @property {() => string} ffmpeg
 * @property {(cmd: Record<string, any>) => void} send  a command to the phone (devices.js)
 * @property {import("./stall").Recovery} [recovery]
 * @property {string} [version]
 * @property {Function} [spawn]
 * @property {typeof net.connect} [connect]
 * @property {() => number} [now]
 * @property {(line: string) => void} [log]
 * @property {{ setInterval: typeof setInterval, clearInterval: typeof clearInterval, setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} [timers]
 */

/**
 * @param {PlayerDeps} deps
 * @param {{ deviceId: string, name: string, quality: "opus" | "lossless", host: string }} o
 */
function createPhonePlayer(deps, o) {
  const now = deps.now || Date.now;
  const T = deps.timers || { setInterval, clearInterval, setTimeout, clearTimeout };
  const connect = deps.connect || net.connect;
  const log = deps.log || (() => { /* no log asked for */ });
  const observe = deps.recovery && createStallRecovery(deps.recovery, now, line => { note(line); log(line); });
  const dir = path.join(deps.dir, o.deviceId);
  let quality = o.quality;
  let coreHost = o.host;

  /** @type {any} */
  const s = { sock: null, connected: false, everConnected: false, stopped: true, lastHeard: 0, boot: now(), beat: null,
    tick: null, retry: null, n: 0, /** @type {any} */ current: null, /** @type {any} */ pending: null, kept: [],
    device: { session: 0, position: 0, buffered: /** @type {number | null} */ (null), state: "stopped", at: 0 },
    lastBytes: 0, streams: [],
    /** @type {Array<{ at: number, what: string }>} */ trail: [] };

  /**
   * The trail (v1.9.72-t10): what Roon asked, what Roon was told and what the phone said, for the debug answer — a
   * phone that plays a few seconds and moves on is diagnosed from it, not guessed at. Its last 400 lines (v1.9.72-t17;
   * 80 before, a few minutes of skipping: the owner's log of 2026-10-29 was saved after the stutter it was for had gone
   * from it).
   * @param {string} what
   */
  function note(what) {
    s.trail.push({ at: now(), what });
    if (s.trail.length > TRAIL) s.trail.splice(0, s.trail.length - TRAIL);
  }

  /** @param {Buffer} b */
  function send(b) { if (s.connected && s.sock && !s.sock.destroyed) s.sock.write(b); }

  /** The phone's place in its session now, bounded by report freshness and what it actually buffered. */
  function position() {
    const d = s.device;
    if (d.state !== "playing") return d.position;
    const extra = Math.min(Math.max(0, now() - d.at), FRESH_REPORT_MS);
    const est = d.position + extra;
    return d.buffered != null ? Math.min(est, d.buffered) : est;
  }

  /** The current session's segment the phone is in, and its row in the timeline. */
  function where() {
    const sess = s.current;
    if (!sess || s.device.session !== sess.n) return null;
    const tl = sess.timeline(), p = position();
    let i = 0;
    while (i + 1 < tl.length && p >= tl[i + 1].start) i++;
    return tl.length ? { sess, tl, i, row: tl[i], p, meta: sess.meta[i] } : null;
  }

  /** @param {string} event @param {number} [serverTimestamp] */
  function status(event, serverTimestamp) {
    const w = where();
    const elapsed = !w ? 0 : w.meta && w.meta.earlyAt != null ? 0 : Math.max(0, w.p - w.row.start);
    const left = w ? Math.max(0, w.row.start + w.row.length - w.p) : 0;
    if (event !== "STMt") note("told Roon " + event + " (elapsed " + Math.round(elapsed) + " ms" + (w ? ", segment " + w.i : "") + ")");
    send(P.stat(event, { bufferSize: BUFFER, bufferFull: 0, bytesReceived: s.lastBytes, jiffies: (now() - s.boot) >>> 0,
      outputSize: OUTPUT, outputFull: Math.min(OUTPUT, Math.round(left / 1000 * 176400)), elapsedMs: elapsed,
      serverTimestamp: serverTimestamp || 0 }));
  }

  /** A new session, its file, and the old ones beyond the last two removed. @param {{ rate: number, bits: number }} fmt */
  function newSession(fmt) {
    fs.mkdirSync(dir, { recursive: true });
    const n = ++s.n;
    const file = path.join(dir, "s" + n + (quality === "lossless" ? ".flac" : ".ogg"));
    const sess = createSession({ ffmpeg: deps.ffmpeg(), spawn: deps.spawn, now,
      firstOutput: ms => note("session " + n + " first encoded bytes in " + ms + " ms") }, { n, quality, file, rate: fmt.rate, bits: fmt.bits });
    /** @type {any} */ (sess).meta = [];
    /** @type {any} */ (sess).file = file;
    s.kept.push(sess);
    while (s.kept.length > 3) {
      const index = s.kept.findIndex((/** @type {any} */ x) => x !== s.current && x !== s.pending && x !== sess);
      const [old] = s.kept.splice(index, 1);
      old.close();
      fs.rm(old.file, { force: true }, () => { /* gone already is as good */ });
    }
    return sess;
  }

  /** @param {any} sess @param {boolean} play */
  function open(sess, play) {
    observe?.(null);
    s.current = sess;
    s.device = { session: sess.n, position: 0, buffered: 0, state: play ? "buffering" : "paused", at: now() };
    note("phone told to open session " + sess.n + (play ? ", playing" : ", paused"));
    deps.send({ op: "open", session: sess.n, url: "/api/phone/audio?device_id=" + o.deviceId + "&session=" + sess.n, play });
  }

  /** Roon's strm s: a stream, given to a session once its first bytes say its format. @param {any} st */
  function start(st) {
    for (const old of s.streams) old.close();
    s.lastBytes = 0;
    status("STMc");
    const repair = fragment.repairFor(s.current, now());
    if (repair) repair.used = true;
    const play = st.autostart === "1" || st.autostart === "3";
    /** @type {any} */
    let seg = null;
    let head = Buffer.alloc(0);
    const host = st.serverIp === "0.0.0.0" ? coreHost : st.serverIp;
    const stream = openStream({ connect }, { host, port: st.serverPort, request: st.request, file: null, cap: 0,
      onHeaders(h) { send(P.resp(h)); },
      onData(bytes) { s.lastBytes = bytes; },
      onChunk(chunk) {
        if (seg) return seg.feed(chunk);
        head = Buffer.concat([head, chunk]);
        if (head.length < 42) return true;
        seg = attach(P.flacInfo(head), play, repair, () => stream.resume());
        return seg.feed(head);
      },
      onEnd(e) {
        if (seg) seg.meta.reason = e.reason;
        note("Roon's stream ended (" + (e.reason === 0 ? "all sent" : "reason " + e.reason) + ", " + s.lastBytes + " bytes)");
        s.streams = s.streams.filter((x) => x !== stream);
        send(P.dsco(e.reason));
        // A stream shorter than a FLAC header: what came is still its sound, if any; none is said as a decoder would.
        if (!seg && head.length && e.reason !== 1) {
          seg = attach(P.flacInfo(head), play, repair, () => { /* it has ended */ });
          seg.meta.reason = e.reason;
          seg.feed(head);
        }
        if (seg) seg.end(e.reason === 0);
        else if (e.reason !== 1) status("STMn");
      } });
    s.streams.push(stream);
  }

  /**
   * A stream's segment: in the current session, or a new one (the first, after a stop, or lossless at a new rate,
   * which waits for the phone to finish the old: §4.9).
   * @param {{ rate: number, bits: number } | null} info @param {boolean} play @param {any} repair @param {() => void} onDrain
   */
  function attach(info, play, repair, onDrain) {
    const fmt = { rate: info ? info.rate : 44100, bits: info ? info.bits : 16 };
    const cur = s.current;
    if (repair && cur?.meta[0]?.repair === repair) cur.end(); else repair = null;
    let sess;
    if (!cur || cur.closed) { sess = newSession(fmt); open(sess, play); }
    else if (cur.ending || (quality === "lossless" && (cur.rate !== fmt.rate || cur.bits !== (fmt.bits > 16 ? 24 : 16)))) {
      sess = newSession(fmt);
      if (!cur.ending) cur.end();
      if (s.pending) {
        note("preload " + s.pending.n + " superseded by " + sess.n);
        s.pending.close();
      }
      s.pending = sess;
      note("session " + sess.n + " waits for the phone to finish session " + cur.n);
      deps.send({ op: "preload", session: sess.n, url: "/api/phone/audio?device_id=" + o.deviceId + "&session=" + sess.n });
    } else sess = cur;
    note("Roon's stream " + fmt.rate + " Hz/" + fmt.bits + " bit → session " + sess.n + ", segment " + sess.meta.length + " (" + quality + ")");
    const meta = { started: false, decoderDone: false, endSent: false, earlyAt: null, stopsLeft: 0, slow: false, reason: /** @type {number | null} */ (null) };
    if (repair) Object.assign(meta, { replacement: true });
    sess.meta.push(meta);
    /** @param {{ index: number, soundMs: number, turnMs: number | null }} d */
    const done = (d) => {
      const why = meta.reason == null ? "Rouen's decoder stopped before Roon's stream ended" : ENDED[meta.reason] || "reason " + meta.reason;
      const short = d.soundMs < SHORT_MS ? " — short: " + why : "";
      note("segment " + d.index + " of session " + sess.n + ": " + secs(d.soundMs) + " of sound" +
        (d.turnMs == null ? ", all in before its turn" : ", in " + secs(d.turnMs) + " from its turn") + short);
    };
    return Object.assign(sess.add(onDrain, done, repair?.trim), { meta });
  }

  /** @param {number} ms */
  function secs(ms) { return (ms / 1000).toFixed(1) + " s"; }

  /**
   * A stream coming slower than it plays (v2.0.1-t1), said once for it: its sound since its turn against the time
   * since, and how much the phone had left of what was made (when the phone is in that session).
   * @param {any} sess
   */
  function pace(sess) {
    const pc = sess && sess.pace();
    if (!pc || pc.wallMs < SLOW_AFTER_MS || pc.soundMs >= pc.wallMs) return;
    const m = sess.meta[pc.index];
    if (!m || m.slow) return;
    m.slow = true;
    const tl = sess.timeline(), last = tl[tl.length - 1];
    const left = s.device.session === sess.n && last ? Math.max(0, last.start + last.length - position()) : null;
    note("Roon's stream for segment " + pc.index + " of session " + sess.n + " is coming slower than it plays: " +
      secs(pc.soundMs) + " of sound in " + secs(pc.wallMs) + (left == null ? "" : "; the phone has " + secs(left) + " of what was made left to play"));
  }

  /** Each quarter second: STMs, STMd and the early STMu, from where the phone is. */
  function tick() {
    pace(s.current);
    pace(s.pending);
    const w = where();
    if (!w || !w.meta) return;
    if (s.device.state === "playing" && !w.meta.started) {
      w.meta.started = true;
      status("STMs");
    }
    if (w.i === 0 && !s.pending) fragment.checkFirstStream(w.sess, note, now());
    if (w.meta.truncated || !w.row.done || !w.row.length || !w.sess.segmentOk(w.i) || w.sess.failed) return;
    const left = w.row.start + w.row.length - w.p;
    const fresh = now() - s.device.at <= FRESH_REPORT_MS;
    if (left <= LEAD_MS && !w.meta.decoderDone && fresh) { w.meta.decoderDone = true; status("STMd"); }
    const last = w.i === w.tl.length - 1;
    if (!last || s.pending || w.sess.ending) return;
    const playing = s.device.state === "playing" && fresh && !fragment.untold(w.sess, w.i, w.p);
    // An open encoder can hold the last frame until more PCM arrives. A phone
    // that already played this clean segment can run dry before it sees EOF.
    const dryTail = fresh && s.device.state === "buffering" && w.meta.started && left <= TAIL_MS;
    const endedAtEnd = s.device.state === "ended" && left <= TAIL_MS;
    if (!w.meta.endSent && ((playing && left <= EARLY_MS) || dryTail || endedAtEnd)) {
      w.meta.endSent = true;
      if (playing || dryTail) {
        w.meta.earlyAt = now();
        w.meta.stopsLeft = 3;
      }
      status("STMu");
    }
    // Give a late stream time to join, but still flush the final packets and
    // EOF at queue end, including when playback cannot advance any further.
    if (w.meta.earlyAt != null && now() - w.meta.earlyAt >= NEXT_WAIT_MS && !s.streams.length &&
        ((playing && left <= FINAL_FLUSH_MS) || dryTail)) {
      note("finishing session " + w.sess.n + " without a following stream");
      w.sess.end();
    }
  }

  /** @param {string} op @param {Buffer} data */
  function onMessage(op, data) {
    if (op === "strm") {
      const st = P.parseStrm(data);
      if (st.command !== "status") note("Roon: strm " + st.command + (st.command === "start" ? " (autostart " + st.autostart + ")" : ""));
      if (st.command === "status") { status("STMt", st.replayGain); return; }
      if (st.command === "start") {
        const w = where();
        if (w?.meta) w.meta.stopsLeft = 0;
        start(st);
        return;
      }
      if (st.command === "pause") { deps.send({ op: "pause" }); status("STMp"); return; }
      if (st.command === "unpause") { deps.send({ op: "play" }); status("STMr"); return; }
      if (st.command === "stop" || st.command === "flush") {
        const repair = fragment.repairFor(s.current, now());
        if (repair && repair.stops-- > 0) { status("STMf"); return; }
        // Roon's stops just after an early STMu are its way to the next stream (§4.1): what plays goes on.
        const w = where();
        // Only protect the third stop during the initial burst. A new start
        // above cancels all protection, even if it follows immediately.
        const limit = w?.meta?.stopsLeft === 1 ? EXTRA_FLUSH_MS : EARLY_STOP_MS;
        if (w?.meta?.stopsLeft > 0 && !w.sess.ending && now() - w.meta.earlyAt < limit) {
          w.meta.stopsLeft--;
          note("its stop ignored: the early STMu's");
          status("STMf");
          return;
        }
        for (const st2 of s.streams) st2.close();
        if (s.current) s.current.close();
        if (s.pending) s.pending.close();
        s.current = s.pending = null;
        deps.send({ op: "stop" });
        status("STMf");
      }
      return;
    }
    if (op === "audg") {
      const g = P.parseAudg(data);
      if (g) deps.send({ op: "volume", gain: Math.max(0, Math.min(1, Math.max(g.left, g.right))) });
      return;
    }
    if (op === "setd" && data[0] === 0) send(P.setdName(zoneName(o.name)));
  }

  function link() {
    const sock = connect({ host: coreHost, port: PORT });
    s.sock = sock;
    const reader = P.createReader();
    sock.on("connect", () => {
      s.connected = true;
      s.lastHeard = now();
      send(P.helo({ mac: macOf(o.deviceId), caps: capsOf(o.name, deps.version || "0"), reconnect: s.everConnected }));
      s.everConnected = true;
      log("joined Roon as " + zoneName(o.name));
    });
    sock.on("data", (/** @type {Buffer} */ chunk) => {
      if (s.sock !== sock) return;
      s.lastHeard = now();
      for (const m of reader.push(chunk)) {
        try { onMessage(m.op, m.data); } catch (e) { log("message " + m.op + ": " + /** @type {Error} */ (e).message); }
      }
    });
    sock.on("error", (/** @type {Error} */ e) => { if (s.sock === sock) log("Roon: " + e.message); });
    sock.on("close", () => {
      if (s.sock !== sock) return;
      s.connected = false;
      if (s.stopped) return;
      s.retry = T.setTimeout(() => { if (!s.stopped && s.sock === sock) link(); }, RECONNECT_MS);
    });
  }

  return {
    get zoneName() { return zoneName(o.name); },
    get running() { return !s.stopped; },
    /** Join Roon (again). */
    start() {
      if (!s.stopped) return;
      s.stopped = false;
      s.beat = T.setInterval(() => {
        if (!s.connected) return;
        if (now() - s.lastHeard > SILENT_MS) { s.sock.destroy(); return; }
        status("STMt");
      }, BEAT_MS);
      s.tick = T.setInterval(tick, TICK_MS);
      link();
    },
    /** Leave Roon: the zone goes (the phone offline, §7 point 2). */
    stop() {
      if (s.stopped) return;
      s.stopped = true;
      T.clearInterval(s.beat);
      T.clearInterval(s.tick);
      if (s.retry) T.clearTimeout(s.retry);
      for (const st of s.streams) st.close();
      for (const sess of s.kept) sess.close();
      if (s.sock) s.sock.destroy();
      s.connected = false;
      s.current = s.pending = null;
    },
    /** @param {"opus" | "lossless"} q  from the next session on */
    setQuality(q) { quality = q; },
    /** @param {string} name  from the next connection on (Roon names the zone at HELO) */
    rename(name) { o.name = name; if (s.sock) s.sock.destroy(); },
    /** @param {string} nextHost  Core address changed (DHCP / migration): reconnect to the new host. */
    setHost(nextHost) {
      if (!nextHost || nextHost === coreHost) return;
      coreHost = nextHost;
      note("Roon Core address changed to " + coreHost);
      if (s.stopped) return;
      if (s.retry) { T.clearTimeout(s.retry); s.retry = null; link(); return; }
      if (s.sock) s.sock.destroy();
    },
    /**
     * The phone's report (§4.10 state); `error`, the phone's player's own, kept in the trail (v1.9.72-t10).
     * @param {{ session: number, position: number, state: string, buffered?: number, cachedAudio?: boolean, error?: string, coreRemaining?: number }} r
     */
    report(r) {
      if (s.pending && r.session === s.pending.n) {
        observe?.(null);
        s.current = s.pending;
        s.pending = null;
        note("phone moved smoothly into preloaded session " + s.current.n);
      }
      if (!s.current || r.session !== s.current.n) return;
      const was = s.device;
      if (r.error || r.state !== was.state || r.session !== was.session) {
        // Buffering: whether Rouen had more of the session to give (the network) or had not made it yet (Roon, ffmpeg).
        const sess = r.state === "buffering" ? s.kept.find((/** @type {any} */ x) => x.n === r.session) : null;
        const made = sess ? " — Rouen had made " + Math.round(sess.bytes / 1024) + " KB of it, " +
          (sess.finished ? "all of it" : sess.closed ? "stopped making it" : "still making it") : "";
        const reserve = r.buffered != null ? ", " + Math.round(r.buffered - r.position) + " ms buffered ahead" : "";
        note("phone: " + r.state + " in session " + r.session + " at " + Math.round(r.position) + " ms" + made + reserve + (r.error ? " — " + r.error : ""));
      }
      const buffered = Number.isFinite(r.buffered) && /** @type {number} */ (r.buffered) >= r.position ? /** @type {number} */ (r.buffered) : null;
      s.device = { session: r.session, position: r.position, buffered, state: r.state, at: now() };
      const meta = s.current.meta[0];
      if (meta && r.coreRemaining != null) fragment.told(meta, r.coreRemaining, r.position, was.session === r.session && now() - was.at > FRESH_REPORT_MS);
      if (!s.pending) fragment.checkFirstStream(s.current, note, now());
      if (r.state === "ended" && s.current && r.session === s.current.n) {
        if (s.pending) { const next = s.pending; s.pending = null; open(next, true); return; }
        if (s.current.ending) {
          s.current = null;
          deps.send({ op: "stop" });
          return;
        }
        const tl = s.current.timeline();
        const lastIdx = tl.length - 1;
        const w = s.current.meta[lastIdx];
        // report() also runs tick(). Only an early transition may suppress the Core's next stop.
        if (w && !w.truncated && !w.endSent && tl[lastIdx].length > 0 && s.current.segmentClean(lastIdx) && !s.current.failed) {
          w.endSent = true;
          status("STMu");
        } else if (w && !w.endSent) note("phone ended session " + r.session + " before segment completed — holding track");
      }
      tick();
      if (deps.recovery && meta?.truncated) {
        const { zone, media } = deps.recovery, track = fragment.candidate(zone(), media, r);
        if (track) fragment.seek(zone(), media, r, track, this.arm(r.session), note);
      }
      if (observe) observe(this.canRecover(r.session) ? r : null,
        r.state === "buffering" && emptyStart(s.current.timeline(), s.current), s.current.headerStalled(r.cachedAudio), !!meta?.truncated);
    },
    /** @param {number} session */
    arm(session) { return fragment.arm(s, session, now()); },
    /** Audio clock in session milliseconds, including any decoded successor.
     * @param {number} session */
    playout(session, cached = false) {
      if (s.current?.n !== session) return null;
      const w = where();
      if (!w) return null;
      const last = w.tl[w.tl.length - 1];
      const end = !w.meta?.truncated && w.row.done && w.sess.segmentOk(w.i) ? Math.round(w.row.start + w.row.length) : null;
      return { end, segment: w.i, start: Math.round(w.row.start), bytes: w.sess.bytes,
        ...(w.meta?.truncated ? { truncated: true } : {}),
        ...(w.sess.headerStalled(cached) ? { headerStalled: true } : {}),
        failed: w.sess.failed, finished: w.sess.finished, available: Math.round(last.start + last.length), early: w.meta?.earlyAt != null };
    },
    /** @param {number} session */
    canRecover(session) {
      if (s.current?.n !== session) return false;
      const w = where();
      return !!w && !s.pending && !w.sess.ending && !w.meta?.endSent;
    },
    note,
    /** A session to send, while it is kept. @param {number} n */
    session(n) { return s.kept.find((/** @type {any} */ x) => x.n === n) || null; },
    /** For the debug answer. */
    info() {
      return { zone: zoneName(o.name), connected: s.connected, quality, session: s.current ? s.current.n : null,
        pending: s.pending ? s.pending.n : null, device: s.device,
        io: s.current?.io,
        timeline: s.current ? s.current.timeline().map((/** @type {any} */ r) => Object.assign({}, r, { ok: s.current.segmentOk(r.index) })) : [],
        // What the phone is hearing (v1.9.72-t12): the open session's quality, rate and bits; Now playing's badge.
        format: s.current ? { quality: s.current.quality, rate: s.current.rate, bits: s.current.bits } : null,
        trail: s.trail.map((x) => new Date(x.at).toISOString().slice(11, 23) + " " + x.what) };
    },
  };
}

module.exports = { createPhonePlayer, zoneName, macOf, capsOf };
