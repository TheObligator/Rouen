// @ts-check
"use strict";
/*
 * routes.js — the phone's API, version 1 (dev/design/android-app.md §4.10, v1.9.72-t5). Every route needs Rouen's
 * login, as every route does (the app's WebView holds the cookie and the player sends it); nothing here opens a route.
 *
 *   A player can identify its connection with link_id on hello, commands and subsequent POSTs.
 *   A 410 retires that connection. A 409 still requests a fresh hello after a server restart.
 *   POST /api/phone/hello      {device_id, name, quality, android?} → {device_id, zone_name, seq, open, away, away_address, core_host, slim_port}
 *   GET  /api/phone/commands   ?device_id&after&wait              → {seq, commands}  (409: hello again)
 *   POST /api/phone/state      {device_id, session, position, state, error?}
 *   GET  /api/phone/audio      ?device_id&session                 → the session, as it is made
 *   GET  /api/phone/now        ?device_id&watch&after&link_id     → what Roon shows for the phone's zone
 *   POST /api/phone/control    {device_id, op}                    → asks Roon, on the phone's zone
 *   POST /api/phone/media      {device_id, track, op, value}      → seek, shuffle or repeat on the displayed track
 *   GET  /api/debug/phones                                        → every phone and its player
 */

const ID = /^[0-9a-f]{32}$/;
/** Roon's Squeezebox (SlimProto) port on the Core — the app connects there itself as its own player at home (§4.21). */
const SLIM_PORT = 3483;
const QUALITIES = new Set(["opus", "lossless"]);
const STATES = new Set(["playing", "paused", "buffering", "stopped", "ended"]);
const OPS = new Set(["play", "pause", "playpause", "next", "previous", "stop"]);

const songClock = require("./song-clock");
const { controlsFor, controlMedia } = require("./media");
const { zoneNamed } = require("./zone");

/**
 * @param {{ get: Function, post: Function }} app
 * @param {{ devices: ReturnType<typeof import("./devices").createDevices>, zones: () => Record<string, any>,
 *   media?: import("./media").PhoneMedia,
 *   onReport?: (res: any, id: string, session: number) => void,
 *   onAway?: (id: string) => void,
 *   control: (zoneId: string, op: string, done: (err: any) => void) => void,
 *   away?: (req: any) => boolean, awayAddress?: () => string | null, coreHost?: () => string | null }} deps
 */
function mountPhone(app, deps) {
  const D = deps.devices;
  const preparing = new Map();
  // Session numbers restart at one when the playback worker is replaced.
  const epoch = require("node:crypto").randomUUID();
  /** @param {any} v */
  const id = (v) => (typeof v === "string" && ID.test(v) ? v : null);

  /** @param {any} res */
  const retired = (res) => res.status(410).json({ error: "Another player took over this phone." });

  app.post("/api/phone/hello", (/** @type {any} */ req, /** @type {any} */ res) => {
    const b = req.body || {};
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 60) : "";
    if (b.link_id !== undefined && !id(b.link_id)) return res.status(400).json({ error: "Invalid link_id." });
    if (!id(b.device_id) || !name || !QUALITIES.has(b.quality)) {
      return res.status(400).json({ error: "device_id (32 hex), name and quality (opus or lossless), please" });
    }
    if (b.verify && D.superseded(b.device_id,b.link_id)) return retired(res);
    if (deps.away?.(req)) deps.onAway?.(b.device_id);
    const out = D.hello({ device_id: b.device_id, link_id: b.link_id, name, quality: b.quality, android: b.android });
    if (!out) return res.status(503).json({ error: "Rouen is not paired with a Roon Core yet." });
    if (b.startup === true) Object.assign(out,{epoch});
    if (b.startup === true && out.open?.position >= 15000) {
      const point = D.session(b.device_id,out.open.session)?.rejoin?.near(out.open.position);
      if (point) out.open = {...out.open, origin:point.ms, position:out.open.position-point.ms, url:out.open.url+"&from="+point.ms};
    }
    // Away from home (§4.7, v1.9.72-t7): whether this hello came over the tailnet, and Rouen's tailnet address,
    // which the app keeps for when home does not answer.
    // The Core's SlimProto host and port (§4.21, v1.9.72-t42): so the app can be its own Squeezebox player at home,
    // connecting to the Core directly — the same host Rouen's server-side player uses. The app uses it only on the
    // server's subnet; away there is no route to the Core's port, and the split head (§4.20) plays direct instead.
    res.json(Object.assign({}, out, { away: deps.away ? deps.away(req) : false, away_address: deps.awayAddress ? deps.awayAddress() : null,
      core_host: deps.coreHost ? deps.coreHost() || null : null, slim_port: SLIM_PORT }));
  });

  app.get("/api/phone/commands", async (/** @type {any} */ req, /** @type {any} */ res) => {
    res.set("Cache-Control", "no-store");
    const dev = id(req.query.device_id);
    const after = /^\d{1,12}$/.test(String(req.query.after)) ? Number(req.query.after) : NaN;
    const wait = req.query.wait === undefined ? 25000 : /^\d{1,6}$/.test(String(req.query.wait)) ? Number(req.query.wait) : NaN;
    if (!dev || Number.isNaN(after) || Number.isNaN(wait)) return res.status(400).json({ error: "device_id, after and wait, please" });
    if (D.superseded(dev, req.query.link_id)) return retired(res);
    if (deps.away?.(req)) deps.onAway?.(dev);
    if (req.query.epoch && req.query.epoch !== epoch) return res.status(409).json({ error: "Player restarted" });
    const p = D.poll(dev, after, wait);
    if (!p) return res.status(409).json({ error: "Say hello first." });
    const answer = await p;
    if (D.superseded(dev, req.query.link_id)) return retired(res);
    res.json(answer);
  });

  app.post("/api/phone/state", (/** @type {any} */ req, /** @type {any} */ res) => {
    const b = req.body || {};
    const dev = id(b.device_id);
    if (dev && D.superseded(dev, b.link_id)) return retired(res);
    if (!dev || !Number.isInteger(b.session) || b.session < 0 || typeof b.position !== "number" || !(b.position >= 0)
      || !STATES.has(b.state)) {
      return res.status(400).json({ error: "device_id, session, position and state, please" });
    }
    // The phone's player's own error, when it has one (v1.9.72-t10): kept in the player's trail, at most 200 characters.
    if (b.epoch && b.epoch !== epoch) return res.status(409).json({ error: "Player restarted" });
    const error = typeof b.error === "string" && b.error ? b.error.slice(0, 200) : undefined;
    const buffered = Number.isFinite(b.buffered) && b.buffered >= b.position ? { buffered: b.buffered } : {};
    const coreRemaining = deps.onReport ? b.coreRemaining :
      require("./stall").remainingMs(D.zoneFor?.(dev, deps.zones?.() || {}));
    const cached = b.cachedAudio === true && b.state === "buffering" && b.position === 0 && b.buffered === 0;
    if (!D.report(dev, { ...(cached ? { cachedAudio: true } : {}), ...(coreRemaining > 0 ? { coreRemaining } : {}), session: b.session, position: b.position, state: b.state, ...buffered, ...(error ? { error } : {}) })) {
      return res.status(409).json({ error: "Say hello first." });
    }
    deps.onReport?.(res, dev, b.session);
    const clock = D.playout?.(dev, b.session, cached);
    if (!deps.onReport) D.observePlayout?.(dev, b, clock, clock ? deps.zones() : {});
    const timing = clock ? { playout: process.env.ROUEN_PHONE_EDGE === "0" ? { ...clock, bytes: undefined } : clock } : {};
    // A long poll can remain stranded on the old cellular connection.
    const missed = id(b.link_id) && Number.isSafeInteger(b.after) && b.after >= 0 ?
      D.commandsSince(dev, b.after) : undefined;
    // Commands always precede this sample. A separated app fills in the
    // zone after observing the worker's clock. A standalone worker has no zone.
    const events = process.env.ROUEN_PHONE_EVENTS !== "0" && b.events === true && id(b.link_id) && Number.isSafeInteger(b.after) && b.after >= 0 ?
      { epoch, ack: missed?.seq ?? b.after, ...(!deps.onReport && clock && deps.media ?
        { now: phoneSample(D, dev, deps.zones(), deps.media) } : {}) } : {};
    if (b.cache_next === true && b.state === "playing") {
      const player = D.timing ? D.timing(dev) : D.list().find(d => d.device_id === dev && d.online)?.player;
      return res.json({ ok: true, ...missed, ...timing, ...events, next_audio: require("./next-cache").nextBoundary(player, b) });
    }
    res.json({ ok: true, ...missed, ...timing, ...events });
  });

  app.get("/api/phone/audio", (/** @type {any} */ req, /** @type {any} */ res) => {
    const dev = id(req.query.device_id);
    const n = /^\d{1,9}$/.test(String(req.query.session)) ? Number(req.query.session) : NaN;
    if (!dev || Number.isNaN(n)) return res.status(400).json({ error: "device_id and session, please" });
    const sess = D.session(dev, n);
    if (!sess) return res.status(404).json({ error: "That session is no longer kept." });
    // Media3 retries at its exact byte position. A 200 makes it read and discard
    // the entire prefix. Only Rouen Android understands a still-growing partial
    // response without a final byte number. A made-up end would truncate the song.
    const match = /^bytes=(\d+)-$/.exec(req.headers?.range || "");
    const android = /^RouenAndroid\//.test(req.headers?.["user-agent"] || "");
    const offset = match && (sess.finished || android) ? Number(match[1]) : 0;
    const size = req.query.from && sess.rejoin?.size ?
      sess.rejoin.size(Number(req.query.from), sess.bytes, sess.finished) : sess.bytes;
    if (offset && size == null) return res.status(416).end();
    if (offset && (offset > size || (sess.finished && offset === size))) {
      res.set("Content-Range", "bytes */" + size);
      return res.status(416).end();
    }
    const suffix = req.query.from ? sess.rejoin?.suffix(Number(req.query.from),offset) : null;
    if (req.query.from && !suffix) return res.status(416).end();
    res.status(offset ? 206 : 200);
    if (offset && sess.finished) res.set("Content-Range", "bytes " + offset + "-" + (size - 1) + "/" + size);
    res.set("Content-Type", sess.quality === "lossless" ? "audio/flac" : "audio/ogg");
    res.set("Cache-Control", "no-store");
    // Keep NAT/Tailscale mappings alive while the phone waits at the live edge of a track,
    // and send response headers right away so the client does not time out waiting for ffmpeg.
    req.socket?.setKeepAlive?.(true, 15000);
    res.flushHeaders?.();
    // In the phone's trail (v1.9.72-t17): each fetch of its audio, and how much it got and why its sending ended.
    const from = Date.now();
    D.note(dev, "the phone fetches session " + n + " (" + sess.quality + ")" + (offset ? " from byte " + offset : ""));
    if (suffix) {
      res.once("close", () => suffix.stream.destroy());
      suffix.stream.once("error", () => res.destroy());
      suffix.stream.pipe(res);
      suffix.sendHeader();
    }
    sess.pipeTo(suffix?.stream || res, (/** @type {{ sent: number, why: string }} */ e) =>
      D.note(dev, "session " + n + " to the phone: " + e.sent + " bytes in " + (Date.now() - from) + " ms, " + e.why), suffix?.offset ?? offset);
  });

  app.get("/api/phone/now", (/** @type {any} */ req, /** @type {any} */ res) => {
    res.set("Cache-Control", "no-store");
    const dev = id(req.query.device_id);
    if (!dev || !D.zoneName(dev)) return res.status(409).json({ error: "Say hello first." });
    const read = () => phoneSample(D, dev, deps.zones(), deps.media);
    const changes = res.locals?.phoneChanges;
    if (!changes || !deps.media) return res.json(read());
    const current = () => !D.superseded(dev, req.query.link_id);
    if (!current()) return retired(res);
    const after = req.query.after;
    const sample = read();
    // A missing title can be the brief gap between two zone updates. Watch it too.
    const cursor = (/** @type {typeof sample} */ s) => s.controls?.track || "-";
    if (after !== cursor(sample)) return res.json({ ...sample, watch: true });

    // Never hold a stale snapshot. Re-resolve the phone and read the latest
    // position on timeout, or reply as soon as its track identity changes.
    const wake = require("node:async_hooks").AsyncResource.bind(() => check(false));
    const timer = setTimeout(() => check(true), 5000);
    function close() { clearTimeout(timer); changes.delete(wake); }
    function check(/** @type {boolean} */ timeout) {
      if (res.destroyed) return close();
      if (!current()) { close(); return retired(res); }
      const latest = read();
      if (!timeout && cursor(latest) === after) return;
      close();
      res.json({ ...latest, watch: true });
    }
    res.once("close", close);
    changes.add(wake);
  });

  app.post("/api/phone/media", (/** @type {any} */ req, /** @type {any} */ res) => {
    const b = req.body || {};
    const dev = id(b.device_id);
    if (dev && D.superseded(dev, b.link_id)) return retired(res);
    if (!dev || !deps.media || !D.zoneName(dev)) return res.status(409).json({ error: "Phone unavailable." });
    if (b.op === "seek") preparing.delete(dev);
    return controlMedia(D.zoneFor(dev, deps.zones()), deps.media, b, res);
  });

  // Keep a bounded ledger for lost replies. A query is a distinct op so an
  // older server can only reject it, never execute another Next.
  /** @type {Map<string, { outcome: string, at: number }>} */
  const skips = new Map();
  app.post("/api/phone/control", (/** @type {any} */ req, /** @type {any} */ res) => {
    const b = req.body || {};
    const dev = id(b.device_id);
    if (dev && D.superseded(dev, b.link_id)) return retired(res);
    const key = dev && id(b.link_id) && typeof b.operation === "string" &&
      /^[0-9a-f-]{36}$/.test(b.operation) ? dev + "/" + b.link_id + "/" + b.operation : "";
    const skip = b.op === "next" || b.op === "previous";
    const old = key ? skips.get(key) : null;
    if (old && Date.now() - old.at < 120000 && (skip || b.op === "outcome"))
      return res.status(old.outcome === "rejected" && skip ? 502 : 200).json({ outcome: old.outcome });
    if (key && b.op === "outcome") return res.json({ outcome: "unknown" });
    if (!dev || !OPS.has(b.op)) return res.status(400).json({ error: "device_id and op (" + [...OPS].join(", ") + "), please" });
    const name = D.zoneName(dev);
    if (!name) return res.status(409).json({ error: "Say hello first." });
    const z = D.zoneFor(dev, deps.zones());
    if (!z) return res.status(404).json({ error: "Roon does not show " + name + " yet: enable it in Roon, Settings → Audio." });
    // A delayed retry on a different song must not advance the queue twice.
    if ((b.op === "next" || b.op === "previous") && b.track !== undefined &&
        (!deps.media || controlsFor(z, deps.media)?.track !== b.track))
      return res.status(409).json({ changed: true, error: "Phone zone or track changed." });
    const record = { outcome: "pending", at: Date.now() };
    if (key && skip) {
      if (skips.size >= 512) skips.delete(/** @type {string} */ (skips.keys().next().value));
      skips.set(key, record);
    }
    if (b.op !== "play") require("../zone-resume").cancel(z);
    if (skip || b.op === "stop") songClock.clear(z);
    const dispatch = () => deps.control(z.zone_id, b.op, (/** @type {any} */ err) => {
      record.outcome = err ? "rejected" : "accepted";
      if (err) return res.status(502).json({ error: typeof err === "string" ? err : "Roon refused it." });
      res.json({ ok: true });
    });
    // Seek first only when the phone was heard somewhere else than Roon saved. Never ask for the position Roon
    // already holds: right after an unfinished suspend, a seek before Play can hang the Core's zone for minutes.
    const target = b.op === "play" && id(b.link_id) ? songClock.resumeTarget(z, b.link_id) : null;
    if (target == null || !deps.media) {
      preparing.delete(dev);
      return dispatch();
    }
    // One explicit Play owns this correction. A newer command or a replaced
    // phone must never be followed by a delayed Play from the old request.
    const media = deps.media;
    if (record.at - preparing.get(dev)?.at < 5000) return res.json({ ok: true });
    const track = controlsFor(z, media)?.track;
    const before = z.now_playing.seek_position;
    preparing.set(dev, record);
    console.log("[phone] requesting resume seek before Play at " + target + "s (Roon saved " + before + "s)");
    // Seeking is a correction, not a prerequisite for Play. A suspended
    // decoder can leave the seek unanswered. Settle once, even on a late reply.
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer;
    const finish = (/** @type {any} */ err) => {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      const current = D.zoneFor(dev, deps.zones());
      const owns = preparing.get(dev) === record;
      if (owns) preparing.delete(dev);
      const pos = current?.now_playing?.seek_position;
      if (!owns || Date.now() - record.at > 5000 || D.superseded(dev, b.link_id) || controlsFor(current, media)?.track !== track ||
          (pos !== before && pos !== target) || !["playing", "paused"].includes(current?.state))
        return res.status(410).json({ error: "Resume superseded." });
      if (err) console.warn("[phone] resume correction unavailable, keeping Roon's position");
      if (current.state === "playing") return res.json({ ok: true });
      dispatch();
    };
    timer = setTimeout(() => finish("timeout"), 1500);
    media.transport.seek(z.zone_id, "absolute", target, finish);
  });

  app.get("/api/debug/phones", (/** @type {any} */ req, /** @type {any} */ res) => {
    res.set("Cache-Control", "no-store");
    const phones = D.list();
    songClock.annotate(phones, D, deps.zones());
    res.json({ design: "dev/design/android-app.md §4.9, §4.10", phones });
  });
}

/** @param {any} z @param {import("./media").PhoneMedia} [media] */
function phoneNow(z, media) {
  const np = z && z.now_playing, l = (np && np.three_line) || {};
  return { zone_id: z ? z.zone_id : null, state: z ? z.state || null : null, title: l.line1 || null,
    artist: l.line2 || null, album: l.line3 || null, image_key: (np && np.image_key) || null,
    ...(media ? { controls: controlsFor(z, media) } : {}),
    ...(np?.queue_item_id != null ? { queue_item_id: String(np.queue_item_id) } : {}),
    length: np && typeof np.length === "number" ? np.length : null,
    seek: np && typeof np.seek_position === "number" ? songClock.seconds(z) : null };
}

/** @param {ReturnType<typeof import("./devices").createDevices>} devices @param {string} id
 * @param {Record<string, any>} zones @param {import("./media").PhoneMedia} [media] */
function phoneSample(devices, id, zones, media) {
  const zone = devices.zoneFor(id, zones);
  const sample = phoneNow(zone, media);
  const tail = devices.audible?.(zone, zones);
  return tail ? { ...sample, audible_session: tail.session, audible_end: tail.end } : sample;
}

module.exports = { mountPhone, zoneNamed, phoneNow, phoneSample };
