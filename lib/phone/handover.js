// @ts-check
"use strict";
/*
 * handover.js — the queue follows the phone, home and away (dev/design/queue-transfer.md §2, 2.0.9-t12; the owner,
 * 2026-12-12: "Yes, build it that way"), as Mandarin's item 570 does it.
 *
 *   GET  /api/settings/transfer                         → { out, in, homeZone, zones: [{ id, name }] } (the home zones to choose from)
 *   POST /api/settings/transfer  { out?, in?, homeZone? } → { out, in, homeZone } as stored
 *   POST /api/phone/take         { device_id }           → { moved, name } | { none, why } | 503 (the phone unknown, or its zone not in Roon yet)
 *   POST /api/phone/give         { device_id, late?, away_ms?, join? } → { moved, name } | { none, why } | 409 "<zone> is playing"
 *
 * The phone is a Roon zone of its own ("Rouen <phone>", android-app.md §4.23), so a move is Roon's transfer_zone between
 * a home zone and the phone's, held paused at the end. The app (HomeAway.kt) asks as it leaves home and comes back.
 */

const QUALITIES = new Set(["opus", "lossless"]);
const ID = /^[0-9a-f]{32}$/;
/** How often Roon's zones are looked at for the last one that played. */
const EVERY_MS = 5000;
/** The second pause, for a zone Roon starts as the move lands. */
const AGAIN_MS = 1500;
/** Listening elsewhere this long since the phone's is newer than it: trying a zone for a moment is not. */
const NEWER_S = 60;
/** How far back to look when the app doesn't say how long ago it was away. */
const DAY_MS = 24 * 60 * 60 * 1000;
/** A Play pressed on the phone this recently may still be opening. */
const PRESSED_MS = 10000;
const { hasSome } = require("./kept-queue");
const DEFAULTS = Object.freeze({ out: true, in: true, homeZone: "" });

/**
 * @typedef {{ zone_id: string, display_name?: string, state?: string, now_playing?: any, queue_items_remaining?: number }} Zone
 * @typedef {{ out: boolean, in: boolean, homeZone: string }} Prefs
 * @typedef {{ status: number, body: Record<string, any> }} Answer
 * @typedef {{ name: string, quality: "opus" | "lossless" }} Join  what hello says of a phone (routes.js)
 */

/**
 * @param {{ zones: () => Record<string, Zone>, devices: Pick<ReturnType<typeof import("./devices").createDevices>, "zoneName" | "zoneFor" | "containsPhone" | "list" | "hello">,
 *   control: (zoneId: string, op: string, done: (err: any) => void, why?: import("./commands").Reason) => void,
 *   transfer: (from: string, to: string, done: (err: any) => void) => void,
 *   settings: { load: () => Record<string, any>, save: (patch: Record<string, any>) => any },
 *   storage?: any, now?: () => number, look?: (deviceId: string) => Promise<any>, heardElsewhere?: (zoneId: string, since: number) => number,
 *   log?: (line: string) => void, sleep?: (ms: number) => Promise<void>, every?: (fn: () => void, ms: number) => void }} d
 *   look: the phone's zone once it shows the queue Roon kept for it (kept-queue.js); heardElsewhere: seconds its
 *   listener has heard on other zones since a time (lib/listening)
 */
function createHandover(d) {
  const log = d.log || ((line) => { console.log("[handover] " + line); });
  const sleep = d.sleep || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  /** The zone that most recently began playing, and whether it was playing at the last look. */
  let last = /** @type {string | null} */ (null);
  const wasPlaying = new Set();

  /** @returns {Prefs} */
  function prefs() {
    const t = d.settings.load().transferQueue;
    const o = t && typeof t === "object" ? t : {};
    return { out: o.out !== false, in: o.in !== false, homeZone: typeof o.homeZone === "string" ? o.homeZone : DEFAULTS.homeZone };
  }

  /** A group containing a phone must never be a home transfer target. */
  function homeZones() {
    return Object.values(d.zones() || {}).filter(z => z && z.zone_id && !d.devices.containsPhone(z));
  }
  const nameOf = (/** @type {Zone} */ z) => z.display_name || z.zone_id;

  /** The last zone that played, still in Roon; after a restart, until one plays, a paused zone with something on it. */
  function lastZone() {
    const zs = homeZones();
    return zs.find((z) => z.zone_id === last) || zs.find((z) => z.state === "paused" && hasSome(z)) || null;
  }

  /** @param {string} zoneId @param {string} op @returns {Promise<any>} */
  const ask = (zoneId, op) => new Promise((resolve) => { d.control(zoneId, op, (err) => resolve(err || null), "handover"); });
  /** @param {string} from @param {string} to @returns {Promise<any>} */
  const move = (from, to) => new Promise((resolve) => { d.transfer(from, to, (err) => resolve(err || null)); });
  /** Held paused: at once, and again a moment later (Roon may start the zone as the move lands). @param {string} zoneId */
  async function hold(zoneId, stillCurrent = () => true) {
    await ask(zoneId, "pause");
    await sleep(AGAIN_MS);
    if (stillCurrent()) await ask(zoneId, "pause");
  }
  // Keep an explicit Play distinct from Roon automatically starting a moved queue.
  const holds = new Map();
  /** When Play was last pressed on a zone. @type {Map<string, number>} */
  const pressed = new Map();
  const clock = d.now || Date.now;
  function explicitPlay(/** @type {string} */ id) { holds.delete(id); pressed.set(id, clock()); }
  const inUse = (/** @type {Zone} */ z) => z.state === "playing" || z.state === "loading" ||
    clock() - (pressed.get(z.zone_id) ?? -Infinity) < PRESSED_MS;
  async function movePaused(/** @type {string} */ from, /** @type {string} */ to) {
    const token = {};
    holds.set(to, token);
    const current = () => holds.get(to) === token;
    try {
      const error = await move(from, to);
      if (!error && current()) await hold(to, current);
      return error;
    } finally { if (current()) holds.delete(to); }
  }
  const pending = require("./pending-home").createPendingHome({
    prefs, move, hold, log, storage:d.storage, devices:d.devices, zones:d.zones, now:d.now
  });
  /** One look at Roon's zones: a zone that has begun playing since the last look becomes the last zone. */
  function note() {
    const zs = homeZones();
    for (const z of zs) {
      if (z.state === "playing" && !wasPlaying.has(z.zone_id)) last = z.zone_id;
    }
    wasPlaying.clear();
    for (const z of zs) if (z.state === "playing") wasPlaying.add(z.zone_id);
    if (last && !zs.some((z) => z.zone_id === last)) last = null;
    return pending.tick(zs).catch(() => log("pending check failed"));
  }

  /** @param {any} err */
  const said = (err) => (typeof err === "string" ? err : JSON.stringify(err));
  /** @param {string} why @returns {Answer} */
  const none = (why) => { log("nothing moved: " + why); return { status: 200, body: { none: true, why } }; };

  /** Not an answer about the queue: the app asks again. @param {string} error @param {{ later?: boolean }} [o]  not in
   *  seconds @returns {Answer} */
  const again = (error, o = {}) => ({ status: 503, body: { error, ...o } });

  /** The phone's own zone, or an answer saying why there is none. @param {any} deviceId */
  function phoneOf(deviceId) {
    if (typeof deviceId !== "string" || !ID.test(deviceId)) return { answer: { status: 400, body: { error: "device_id (32 hex), please" } } };
    const name = d.devices.zoneName(deviceId);
    // Not known yet (Rouen just restarted, the phone's hello still to come): asked again, so not a 4xx.
    if (!name) return { answer: { status: 503, body: { error: "Rouen doesn't know this phone yet." } } };
    const z = d.devices.zoneFor(deviceId, d.zones());
    return z ? { zone: /** @type {Zone} */ (z), name } : { name };
  }

  /** The phone's arrival in hand, which ends if it leaves or arrives again while it is looked at. @type {Map<string, object>} */
  const arrival = new Map();
  /** The phone seen away, however often. @param {string} deviceId */
  function left(deviceId) { arrival.delete(deviceId); pending.away(deviceId); }

  /**
   * The phone's zone, looked at until Roon shows the queue it kept (kept-queue.js); or the answer.
   * @param {any} deviceId @returns {Promise<{ answer: Answer } | { zone: Zone, name: string }>}
   */
  async function settled(deviceId) {
    const p = phoneOf(deviceId);
    if (p.answer) return { answer: p.answer };
    const joining = { answer: { status: 503, body: { error: "Roon does not show " + p.name + " yet." } } };
    if (!p.zone) return joining;
    if (!d.look) return { zone: p.zone, name: p.name };
    const zone = await d.look(deviceId);
    return zone ? { zone, name: p.name } : joining;
  }

  /**
   * A phone woken at the door, its player not running (queue-transfer.md §2.5): joined to Roon from here, for the 45
   * seconds a phone that says nothing keeps (devices.js). One that is there, or on its way, is left alone.
   * @param {any} deviceId @param {Join} join
   */
  function joinRoon(deviceId, join) {
    if (typeof deviceId !== "string" || !ID.test(deviceId)) return;
    if (d.devices.list().some((p) => p.device_id === deviceId && p.online)) return;
    log("joining Roon for " + join.name + ", woken at home");
    d.devices.hello({ device_id: deviceId, name: join.name, quality: join.quality });
  }

  /** Leaving home: the last zone's queue onto the phone, held paused. @param {any} deviceId @returns {Promise<Answer>} */
  async function take(deviceId) {
    arrival.delete(deviceId);
    if (pending.leaving(deviceId)) return none("cancelled pending home transfer");
    if (!prefs().out) { const q = phoneOf(deviceId); return q.answer || none("Transfer Queue is off"); }
    const p = await settled(deviceId);
    if ("answer" in p) return p.answer;
    // Listening on the phone already: what it plays is not replaced by a zone's queue.
    if (p.zone.state === "playing") return none(p.name + " is playing");
    if (p.zone.state === "loading" || hasSome(p.zone)) return none("phone already has a queue");
    const src = lastZone();
    if (!src) return none("no zone has played since Rouen started");
    if (!hasSome(src)) return none(nameOf(src) + " has nothing queued");
    if (src.state === "playing") await ask(src.zone_id, "pause");
    const err = await movePaused(src.zone_id, p.zone.zone_id);
    if (err) { log("leaving home: Roon refused the move from " + nameOf(src) + ": " + said(err)); return { status: 502, body: { error: said(err) } }; }
    log("leaving home: " + nameOf(src) + "'s queue on " + p.name + ", paused");
    return { status: 200, body: { moved: true, name: nameOf(src) } };
  }

  /** Coming home: the phone's queue to the home zone, held paused, unless that zone is playing.
   * late: nothing saw the phone arrive, or it was hours ago: it gives way to whatever was played since the phone was last
   * away, awayMs ago. join: the phone's player isn't running; Rouen joins Roon for it.
   * @param {any} deviceId @param {{ late?: boolean, awayMs?: number, join?: Join }} [o] @returns {Promise<Answer>} */
  async function give(deviceId, { late = false, awayMs = DAY_MS, join } = {}) {
    if (join && !prefs().in) return none("Away from Home Transfer Queue is off");
    // At the door the home zone may not be on yet: no answer about the queue, and nothing to join Roon for.
    if (join && !pending.target() && !lastZone()) return again("No home zone has a queue or has played yet.", { later: true });
    if (join) joinRoon(deviceId, join);
    const mine = {};
    arrival.set(deviceId, mine);
    const p = await settled(deviceId);
    if (arrival.get(deviceId) !== mine) return again("The phone left, or arrived again.");
    arrival.delete(deviceId);
    if ("answer" in p) return p.answer;
    if (pending.pinned(deviceId)) return none("waiting for the default home zone");
    const phone = p.zone;
    if (late && inUse(phone)) return none(p.name + " is in use");
    if (late && (d.heardElsewhere?.(phone.zone_id, clock() - awayMs) || 0) > NEWER_S) return none("there was newer listening than the phone's");
    const pausePhone = async () => { if (phone.state === "playing") await ask(phone.zone_id, "pause"); };
    if (!prefs().in) { await pausePhone(); return none("Away from Home Transfer Queue is off"); }
    if (!hasSome(phone)) return none("nothing is queued on " + p.name);
    if (!pending.begin(deviceId)) return again("Another queue is on its way home.");
    const to = pending.target() ? pending.find(homeZones()) : lastZone();
    if (!to && pending.target()) {
      // Register before asking Roon so a departure or track change during the
      // asynchronous pause can invalidate this arrival.
      if (!pending.wait(deviceId, phone)) return none("home transfer unavailable");
      if (phone.state === "playing" || phone.state === "loading") {
        const err = await ask(phone.zone_id, "pause");
        if (err) { pending.cancel(deviceId); return { status:502, body:{error:said(err)} }; }
      }
      const current = d.zones()[phone.zone_id];
      if (current) pending.changed(current);
      if (!pending.pinned(deviceId)) return none("home transfer cancelled");
      return {status:200,body:{pending:true,why:"waiting for the default home zone"}};
    }
    if (!to) { await pausePhone(); return none("there is no home zone to give it to"); }
    if (to.state === "playing" || to.state === "loading") {
      await pausePhone();
      log("home again: " + nameOf(to) + " is playing, so the queue stayed on " + p.name);
      return { status: 409, body: { error: nameOf(to) + " is playing" } };
    }
    await pausePhone();
    const err = await movePaused(phone.zone_id, to.zone_id);
    if (err) { log("home again: Roon refused the move to " + nameOf(to) + ": " + said(err)); return { status: 502, body: { error: said(err) } }; }
    log("home again: " + p.name + "'s queue on " + nameOf(to) + ", paused");
    return { status: 200, body: { moved: true, name: nameOf(to) } };
  }

  /** A change from the page, checked whole before anything is kept. @param {any} b @returns {Prefs | { error: string }} */
  function setPrefs(b) {
    const cur = prefs();
    if (!b || typeof b !== "object") return { error: "A JSON body, please." };
    for (const k of ["out", "in"]) if (k in b && typeof b[k] !== "boolean") return { error: k + " must be true or false" };
    if ("homeZone" in b && (typeof b.homeZone !== "string" || b.homeZone.length > 200)) return { error: "homeZone must be a zone id, or empty" };
    const next = { out: "out" in b ? b.out : cur.out, in: "in" in b ? b.in : cur.in, homeZone: "homeZone" in b ? b.homeZone : cur.homeZone };
    const kept = d.settings.load();
    const before = kept.transferQueue;
    if (d.settings.save({ transferQueue: next }) === false) {
      // A write that failed may have changed the store's cache already (settings.js assigns before it writes): put the
      // kept value back, so the moves go by what the page is told is kept.
      if (before === undefined) delete kept.transferQueue; else kept.transferQueue = before;
      return { error: "Couldn't save it." };
    }
    pending.recheck();
    return prefs();
  }

  (d.every || ((fn, ms) => { setInterval(fn, ms).unref(); }))(note, EVERY_MS);
  /** The zones a Default Home Zone can be: every zone that is not a phone's, by name. */
  const choices = () => homeZones().map((z) => ({ id: z.zone_id, name: nameOf(z) })).sort((a, b) => a.name.localeCompare(b.name));
  return { explicitPlay, left, prefs, setPrefs, note, lastZone, take, give, choices, pending };
}

/** What hello would take (routes.js), or nothing. @param {any} j @returns {Join | undefined} */
function joinOf(j) {
  const name = j && typeof j.name === "string" ? j.name.trim().slice(0, 60) : "";
  return name && QUALITIES.has(j.quality) ? { name, quality: j.quality } : undefined;
}

/** @param {{ get: Function, post: Function }} app @param {ReturnType<typeof createHandover>} h */
function mountHandover(app, h) {
  app.get("/api/settings/transfer", (/** @type {any} */ req, /** @type {any} */ res) => {
    res.set("Cache-Control", "no-store");
    res.json(Object.assign(h.prefs(), { zones: h.choices() }));
  });
  app.post("/api/settings/transfer", (/** @type {any} */ req, /** @type {any} */ res) => {
    const out = h.setPrefs(req.body);
    if ("error" in out) return res.status(400).json(out);
    res.json(out);
  });
  for (const [route, fn] of /** @type {const} */ ([["/api/phone/take", h.take], ["/api/phone/give", h.give]])) {
    app.post(route, async (/** @type {any} */ req, /** @type {any} */ res) => {
      try {
        const b = req.body || {};
        const a = await fn(b.device_id, { late: b.late === true, join: joinOf(b.join),
          awayMs: Number.isFinite(b.away_ms) && b.away_ms >= 0 ? b.away_ms : undefined });
        res.status(a.status).json(a.body);
      } catch (e) {
        console.warn("[handover] " + route + " failed: " + String(e && /** @type {any} */ (e).message));
        res.status(500).json({ error: String(e && /** @type {any} */ (e).message) });
      }
    });
  }
}

module.exports = { createHandover, mountHandover, EVERY_MS, AGAIN_MS };
