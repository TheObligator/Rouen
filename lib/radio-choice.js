// @ts-check
"use strict";
/*
 * radio-choice.js — Random Album Radio's switch for each zone (dev/design/queue-transfer.md §3, 2.1.1-t86).
 *
 * On for every zone unless you switched it off there. Only you change it: Rouen's Settings (POST /api/radio) or Roon's
 * settings page for the extension. What is kept is the zones you switched OFF (settings.json `radioOff`), so a zone
 * Roon has just made, or given a new id, is on. Until t86 the zones switched ON were kept (`radioZones`, still in older
 * settings files and no longer read), and a queue transfer or Roon Radio took a zone out of them for good.
 *
 * Chosen and running are two things. Roon Radio fills the same queue, so while it is on for a zone ours waits, and
 * goes on again when it is off. The switch in Rouen shows which of the two is running.
 *
 *   has(zoneId)            switched on (chosen)
 *   runs(zoneId)           chosen, and Roon Radio is not on there
 *   report(zoneId)         { own, roon } as they stand, for painting both switches
 *   waits(zone)            chosen, but Roon Radio has the zone; said in the log when it changes
 *   standDown(zoneId, cb)  Roon Radio off, because ours is wanted there
 *   set(zoneId, on, by, done)  your choice; the only thing that writes it
 *   routes(app)            GET and POST /api/radio
 */
const { radioToTurnOff } = require("./radio");

const RELEASE_MS = 30000;

/**
 * @param {{ now?: () => number, load: () => any, save: (patch: any) => any, zones: () => Record<string, any>, settingsOf: (zone: any) => any,
 *   connected: () => boolean, change: (zoneId: string, patch: any, cb: (err: any) => void) => void,
 *   accepted: (zone: any, patch: any) => void, forget: (zoneId: string) => void, start: (zoneId: string) => void,
 *   changed: () => void }} d
 *   changed: Roon's settings page is to be drawn again. It saves every switch it shows, so an open one left showing the
 *   old value would put it back.
 */
function createRadioChoice(d) {
  const now = d.now || Date.now;
  /** Zones whose stand-down is waiting on Roon, and since when. Until it answers the zone still reports Roon Radio on,
   * and any push in between must not be read as Roon Radio having the zone. A connection lost meanwhile never answers,
   * so it counts for RELEASE_MS at most. @type {Map<string, number>} */
  const releasing = new Map();
  /** Zones said to be waiting, so the log says it once. @type {Set<string>} */
  const waiting = new Set();

  /** @returns {string[]} */
  function off() { const kept = d.load().radioOff; return Array.isArray(kept) ? kept : []; }
  /** @param {string} id */
  const nameOf = (id) => d.zones()[id]?.display_name || id;
  /** @param {string | null | undefined} id */
  const has = (id) => !!id && !off().includes(id);

  // Read from the live zone, never from what was asked: a change Roon refused must not come back as a switch that moved.
  /** @param {string | null | undefined} id */
  function report(id) {
    const zone = id ? d.zones()[id] : null;
    const roon = zone ? !!d.settingsOf(zone).auto_radio : false;
    return { own: has(id) && !roon, roon };
  }
  /** @param {string} id */
  const runs = (id) => report(id).own;

  /** @param {any} zone */
  function waits(zone) {
    const id = zone.zone_id;
    const yes = !!d.settingsOf(zone).auto_radio && !(now() - (releasing.get(id) ?? -Infinity) < RELEASE_MS);
    if (yes === waiting.has(id)) return yes;
    if (yes) waiting.add(id); else waiting.delete(id);
    console.log(`[radio] Roon Radio ${yes ? "on" : "off"} for ${nameOf(id)} — random album radio ${yes ? "waits" : "goes on"}`);
    return yes;
  }

  // Never throws, and answers false when Roon refused: Roon Radio is then still on, and report() says so.
  /** @param {string} id @param {(released: boolean) => void} cb */
  function standDown(id, cb) {
    const zone = d.zones()[id];
    if (!d.connected() || !zone) return cb(false);
    if (radioToTurnOff("own", d.settingsOf(zone).auto_radio, true) !== "roon") return cb(false);
    releasing.set(id, now());
    d.change(id, { auto_radio: false }, (err) => {
      releasing.delete(id);
      if (err) {
        console.warn(`[radio] could not turn Roon Radio off for ${nameOf(id)}: ${typeof err === "string" ? err : JSON.stringify(err)}`);
        return cb(false);
      }
      d.accepted(d.zones()[id] || zone, { auto_radio: false });
      console.log(`[radio] Roon Radio off for ${nameOf(id)}, for random album radio`);
      cb(true);
    });
  }

  /**
   * Only an explicit "on" may start an idle, empty zone, and only once Roon Radio has let go of it.
   * @param {string} id @param {boolean} on @param {string} by  who asked, for the log
   * @param {(radios: { own: boolean, roon: boolean }, saved?: boolean) => void} [answer]
   */
  function set(id, on, by, answer) {
    /** @param {{ own: boolean, roon: boolean }} radios @param {boolean} [saved] */
    const done = (radios, saved = true) => { d.changed(); answer?.(radios, saved); };
    const kept = off(), rest = kept.filter(z => z !== id);
    if (d.save({ radioOff: on ? rest : [...rest, id] }) === false) {
      d.load().radioOff = kept;   // or it would read as changed until the next start
      console.warn(`[radio] random album radio's switch for ${nameOf(id)} could not be saved`);
      return done(report(id), false);
    }
    console.log(`[radio] random album radio switched ${on ? "on" : "off"} for ${nameOf(id)} (${by})`);
    if (!on) {
      d.forget(id);
      return done(report(id));
    }
    standDown(id, () => {
      const radios = report(id);
      done(radios);
      if (!radios.own || !d.connected()) return;
      try { d.start(id); } catch { /* A later zone event retries the top-up. */ }
    });
  }

  /** @param {any} app */
  function routes(app) {
    app.get("/api/radio", (/** @type {any} */ req, /** @type {any} */ res) => {
      res.json({ enabled: runs(req.query.zone), off: off() });
    });
    app.post("/api/radio", (/** @type {any} */ req, /** @type {any} */ res) => {
      const { zone, enabled } = req.body || {};
      if (!zone) return res.status(400).json({ error: "zone required" });
      // A missing or malformed value must not count as you switching it off.
      if (typeof enabled !== "boolean") return res.status(400).json({ error: "enabled must be a boolean" });
      set(zone, enabled, "Rouen's settings", (radios, saved) =>
        (saved ? res.json({ ok: true, enabled: radios.own, radios }) : res.status(500).json({ error: "Could not save the switch" })));
    });
  }

  return { has, runs, report, waits, standDown, set, routes };
}

module.exports = { createRadioChoice };
