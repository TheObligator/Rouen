// @ts-check
"use strict";
/*
 * devices.js — the phones Rouen plays to (dev/design/android-app.md §4.9 and §4.10, v1.9.72-t5): each one's player
 * (player.js), its commands waiting for it, and whether it is there.
 *
 *   hello     a phone says who it is; its player joins Roon (the zone "Rouen <name>"); a session already playing is
 *             sent to it again, so a phone that restarted picks it up.
 *   poll      the commands long poll. A phone that has not polled for 45 s is offline: its player leaves Roon, and its
 *             zone goes until the phone is back (the owner, §7 point 2).
 *   report    the phone's place and state, for its player to tell Roon.
 */

const songClock = require("./song-clock");
const playout = require("./playout");
const { zoneNamed, containsPhone } = require("./zone");
const PRESENT_MS = 45000, SWEEP_MS = 5000, KEEP_COMMANDS = 100, MAX_WAIT_MS = 25000;

/** Optional, self-reported diagnostics. Never use this to authorize a player.
 * @param {any} value @param {number} at */
function androidBuild(value, at) {
  const { package_name, version, version_code } = value || {};
  if (package_name !== "app.rouen.android.player" && package_name !== "app.rouen.android") return null;
  if (typeof version !== "string" || !/^[0-9][0-9A-Za-z.+_-]{0,63}$/.test(version) ||
      !Number.isSafeInteger(version_code) || version_code < 1 || version_code > 2100000000) return null;
  return { package_name, version, version_code, reported_at: at,
    kind: package_name === "app.rouen.android.player" ? "companion" : "built-in" };
}

/**
 * @typedef {object} DevicesDeps
 * @property {() => string | null} host  the Core's address
 * @property {(o: { deviceId: string, name: string, quality: "opus" | "lossless", host: string },
 *             send: (cmd: Record<string, any>) => void) => ReturnType<typeof import("./player").createPhonePlayer>} makePlayer
 * @property {() => number} [now]
 * @property {{ setInterval: typeof setInterval, clearInterval: typeof clearInterval, setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} [timers]
 */

/** @param {DevicesDeps} deps */
function createDevices(deps) {
  const now = deps.now || Date.now;
  let pinned = (/** @type {string} */ _id) => false;
  const T = deps.timers || { setInterval, clearInterval, setTimeout, clearTimeout };
  /** @type {Map<string, any>} */
  const all = new Map();
  /** @type {any} */
  let sweeper = null;

  /** @param {any} d @param {Record<string, any>} cmd */
  function push(d, cmd) {
    d.seq++;
    d.commands.push(Object.assign({ seq: d.seq }, cmd));
    if (d.commands.length > KEEP_COMMANDS) d.commands.splice(0, d.commands.length - KEEP_COMMANDS);
    if (cmd.op === "open") d.open = Object.assign({}, cmd);
    if (cmd.op === "stop") d.open = null;
    if (cmd.op === "play" && d.open) d.open.play = true;
    if (cmd.op === "pause" && d.open) d.open.play = false;
    for (const w of d.waiters) w();
  }

  /** Remember the stable output across renames and zone ID changes. After a
   * server restart, relearn it from the original source on the next subscription.
   * @param {string} id @param {Record<string, any>} zones */
  function zoneFor(id, zones) {
    const d = all.get(id);
    if (!d) return null;
    const name = d.player.zoneName;
    for (const other of all.values()) {
      if (other !== d && other.player.running && other.player.zoneName === name) return null;
    }
    const z = zoneNamed(zones, name, d.outputId);
    const out = z?.outputs?.[0];
    if (out?.output_id) d.outputId = out.output_id;
    return z;
  }

  /** @param {any} zone @param {Record<string, any>} zones */
  function deviceFor(zone, zones) {
    if (!zone) return null;
    for (const d of all.values()) {
      if (zoneFor(d.id, zones) === zone) return d;
    }
    return null;
  }

  function sweep() {
    for (const d of all.values()) {
      if (d.player.running && !d.waiters.size && now() - d.lastSeen > PRESENT_MS && !pinned(d.id)) {
        d.player.stop();
        d.open = null;
      }
    }
  }

  return {
    zoneFor,
    // The app only needs the registry and format for routing and zone badges. Keep
    // the live players, stream URLs, command sequence and pending polls in the worker.
    registry() {
      return [...all.values()].map(d => ({ device_id: d.id, name: d.name, quality: d.quality,
        online: d.player.running, zone: d.player.zoneName, link: d.link, android: d.android, format: d.player.info().format }));
    },
    /** Read-only mirror in the app container. @param {any[]} rows */
    mirror(rows) {
      const previous = new Map(all);
      all.clear();
      for (const row of rows) {
        const id = row.device_id;
        const prior = previous.get(id);
        if (prior?.link !== row.link) songClock.clear(prior?.clockZone);
        all.set(id, { id, clockZone: prior?.link === row.link ? prior?.clockZone : null, display: prior?.link === row.link && row.online ? prior?.display : null, name: row.name, quality: row.quality, link: row.link, lastSeen: now(),
          android: row.android ?? null, outputId: previous.get(id)?.outputId,
          player: { zoneName: row.zone, running: row.online, info: () => ({ format: row.format }) } });
      }
    },
    phoneName(/** @type {any} */ zone, /** @type {Record<string, any>} */ zones) {
      return deviceFor(zone, zones)?.player.zoneName || null;
    },
    containsPhone(/** @type {any} */ zone) {
      for (const d of all.values()) {
        if (containsPhone(zone, d.player.zoneName, d.outputId)) return true;
      }
      return false;
    },
    /**
     * @param {{ device_id: string, link_id?: string, android?: unknown, name: string, quality: "opus" | "lossless" }} b
     * @returns {{ device_id: string, zone_name: string, seq: number, open: any } | null}  null: no Core to join
     */
    hello(b) {
      const host = deps.host();
      if (!host) return null;
      let d = all.get(b.device_id);
      if (!d) {
        d = { id: b.device_id, name: b.name, quality: b.quality, host, seq: 0, commands: [], waiters: new Set(), lastSeen: now(), open: null };
        const dev = d;
        d.player = deps.makePlayer({ deviceId: b.device_id, name: b.name, quality: b.quality, host }, (cmd) => push(dev, cmd));
        all.set(d.id, d);
      } else {
        if (d.name !== b.name) { d.name = b.name; d.player.rename(b.name); }
        if (d.quality !== b.quality) { d.quality = b.quality; d.player.setQuality(b.quality); }
        if (d.host !== host) { d.host = host; d.player.setHost?.(host); }
      }
      // A transfer can restore an offline phone from a saved record without a live Android link.
      const android = b.link_id ? androidBuild(b.android, now()) : null;
      if (android && (d.link !== b.link_id || d.android?.version_code !== android.version_code ||
          d.android?.package_name !== android.package_name || d.android?.version !== android.version)) {
        d.player.note(`Android ${android.kind} ${android.version} (${android.version_code}) connected`);
      }
      d.android = android;
      // Keep the Roon player and queue. Release any long poll from the previous Android service.
      if (d.link !== b.link_id) {
        songClock.clear(d.clockZone);
        d.clockZone = null;
        d.display = null;
        d.link = b.link_id;
        for (const wake of d.waiters) wake();
      }
      d.lastSeen = now();
      d.player.start();
      if (!sweeper) sweeper = T.setInterval(sweep, SWEEP_MS);
      const info = d.open && d.player.info();
      if (d.open && info && "session" in info) {
        if (!info.session) d.open = null;
        else if (info.session !== d.open.session) {
          d.open = { op: "open", session: info.session, url: "/api/phone/audio?device_id=" + d.id + "&session=" + info.session, play: d.open.play };
        }
      }
      const device = info && info.device;
      // Android needs a known position to align cached audio, including a new stream at zero.
      const open = d.open && Number.isFinite(device?.position) && device.position >= 0 && device.session === d.open.session ? {...d.open, position:device.position} : d.open;
      return { device_id: d.id, zone_name: d.player.zoneName, seq: d.seq, open };
    },
    /** @param {string} id @param {unknown} link */
    superseded(id, link) {
      const d = all.get(id);
      return !!d && d.link !== link;
    },
    /**
     * The commands after `after`, at once or when the next comes, or none after `wait`.
     * @param {string} id @param {number} after @param {number} wait
     * @returns {Promise<{ seq: number, commands: any[] }> | null}  null: say hello first
     */
    poll(id, after, wait) {
      const d = all.get(id);
      if (!d) return null;
      d.lastSeen = now();
      if (!d.player.running) d.player.start();
      const ready = () => d.commands.filter((/** @type {any} */ c) => c.seq > after);
      if (ready().length || after > d.seq) return Promise.resolve({ seq: d.seq, commands: ready() });
      return new Promise((resolve) => {
        /** @type {any} */
        let timer = null;
        const done = () => {
          T.clearTimeout(timer);
          d.waiters.delete(done);
          d.lastSeen = now();
          resolve({ seq: d.seq, commands: ready() });
        };
        timer = T.setTimeout(done, Math.max(0, Math.min(MAX_WAIT_MS, wait)));
        d.waiters.add(done);
      });
    },
    /** @param {string} id @param {{ session: number, position: number, state: string, buffered?: number, cachedAudio?: boolean, error?: string }} r */
    report(id, r) {
      const d = all.get(id);
      if (!d) return false;
      d.lastSeen = now();
      d.player.report(r);
      return true;
    },
    /** @param {string} id @param {number} session */
    arm(id, session) { return all.get(id)?.player.arm?.(session) ?? null; },
    /** @param {string} id @param {number} session */
    playout(id, session, cached = false) { return all.get(id)?.player.playout?.(session, cached); },
    /** @param {string} id @param {any} r @param {any} clock @param {Record<string, any>} zones */
    observePlayout(id, r, clock, zones) {
      const d = all.get(id);
      if (!d || d.link !== r.link_id) return;
      const zone = clock && zoneFor(id, zones);
      if (zone) d.clockZone = zone;
      songClock.observe(zone, r, clock, now());
      d.display = clock?.end && clock.end - r.position <= 25000 ?
        playout.observe(d.display, zone, r, clock, now()) : null;
    },
    /** @param {any} zone @param {Record<string, any>} zones */
    audible(zone, zones) {
      const d = deviceFor(zone, zones);
      return d?.player.running ? playout.audible(d.display, zone, now()) : null;
    },
    /** @param {any} zone @param {Record<string, any>} zones @param {{ track: string, artist: string, album: string }} song */
    playingOut(zone, zones, song) {
      const d = deviceFor(zone, zones);
      return !!d?.player.running && playout.playingOut(d.display, zone, song, now());
    },
    /** @param {string} id @param {number} session */
    canRecover(id, session) {
      const p = all.get(id)?.player;
      return !!p && p.canRecover(session);
    },
    /** Pick up missed commands on a heartbeat without opening another poll.
     * @param {string} id @param {number} after */
    commandsSince(id, after) {
      const d = all.get(id);
      if (!d || after >= d.seq) return undefined;
      return { seq: d.seq, commands: d.commands.filter((/** @type {any} */ c) => c.seq > after) };
    },
    /** A line in the phone's trail (lib/phone/player.js). @param {string} id @param {string} what */
    note(id, what) { const d = all.get(id); if (d) d.player.note(what); },
    /** @param {string} id @param {number} n */
    session(id, n) { const d = all.get(id); return d ? d.player.session(n) : null; },
    /** @param {string} id */
    zoneName(id) { const d = all.get(id); return d ? d.player.zoneName : null; },
    /**
     * What a zone is hearing, when it is a phone's (v1.9.72-t12, Mandarin's Now playing badge): Opus with its bit rate,
     * or lossless with its depth and rate; null for any other zone, or a phone with no session open.
     * @param {any} zone
     * @param {Record<string, any>} [zones]
     * @returns {{ kind: "opus" | "lossless", text: string } | null}
     */
    formatFor(zone, zones = { current: zone }) {
      const f = deviceFor(zone, zones)?.player.info().format;
      if (!f) return null;
      if (f.quality === "opus") return { kind: "opus", text: "256kbps" };
      return { kind: "lossless", text: "Lossless" + (f.bits && f.rate ? " · " + f.bits + "-bit/" + (f.rate / 1000) + " kHz" : "") };
    },
    /** Only inspect the requesting phone during a transition. @param {string} id */
    timing(id) {
      const d = all.get(id);
      return d?.player.running ? d.player.info() : null;
    },
    /** @param {string} host */
    syncHost(host) {
      if (!host) return;
      for (const d of all.values()) if (d.host !== host) {
        d.host = host;
        d.player.setHost?.(host);
      }
    },
    list() {
      return [...all.values()].map((d) => ({ device_id: d.id, name: d.name, quality: d.quality, online: d.player.running,
        last_seen_ms_ago: now() - d.lastSeen, android: d.android, player: d.player.info() }));
    },
    keepWhile(/** @type {(id: string) => boolean} */ fn) { pinned = fn; },
    stopAll() {
      if (sweeper) T.clearInterval(sweeper);
      sweeper = null;
      for (const d of all.values()) { d.player.stop(); for (const w of d.waiters) w(); }
    },
  };
}

module.exports = { createDevices, PRESENT_MS, MAX_WAIT_MS };
