// @ts-check
"use strict";
const { phoneNow } = require("./routes");
const { PLAY_ROUTES } = require("../profiles/routes");

/** Resolve the current unique, ungrouped phone before profiles claim the zone.
 * @param {(device: string) => any} lookup
 * @param {(zone: string) => void} [cancel] */
function destination(lookup, cancel) {
  return (/** @type {any} */ req, /** @type {any} */ res, /** @type {Function} */ next) => {
    const b = req.body;
    if (req.method === "POST" && req.path === "/api/control" && ["pause","stop"].includes(b?.command)) cancel?.(b.zone_or_output_id);
    if (req.method !== "POST" || !["/api/play","/api/playlist/play"].includes(req.path) || b?.phone_device === undefined) return next();
    if (!/^[a-f0-9]{32}$/.test(b.phone_device) || b.zone_or_output_id || b.kind !== "play_now")
      return res.status(400).json({ error:"Invalid phone selection" });
    const zone = lookup(b.phone_device);
    if (!zone) return res.status(409).json({ error:"Phone still joining", joining:true });
    b.zone_or_output_id = zone.zone_id;
    next();
  };
}

// Waiters belong to their original listener even when woken by a Core event.
/** @param {{lookup:(id:string)=>any, preview:(zone:string)=>any, cancel:(id:string)=>void,
 * current:(id:string,link:string)=>boolean, play:(id:string)=>void, queued?:(id:string)=>string|undefined|void,
 * restores?:(body:any)=>boolean, pausingAll?:()=>void}} d  queued: something new is about to be put on this zone, its id
 * when it is a phone's; restores: this play is a saved session's, which asks Roon for its queue first; pausingAll: every zone is about to be paused */
function startup(d) {
  /** @type {Set<() => void>} */
  const waiting = new Set();
  const resolve = destination(d.lookup, d.cancel);
  function changed() { for (const wake of waiting) wake(); }
  /** @param {any} zone */
  function info(zone) {
    return {phone_play:true, resume_play:true, preview:zone ? d.preview(zone.zone_id) : null, zone:phoneNow(zone)};
  }
  function resume(/** @type {any} */ req, /** @type {any} */ res) {
    res.set("Cache-Control","no-store");
    const id = String(req.query.device_id || "");
    const zone = d.lookup(id);
    if (zone || req.query.wait !== "1") return res.json(info(zone));
    const wake = require("node:async_hooks").AsyncResource.bind(() => {
      if (d.lookup(id)) finish();
    });
    const timeout = setTimeout(finish,1200);
    function close() { clearTimeout(timeout); waiting.delete(wake); }
    function finish() {
      close();
      if (!res.destroyed) res.json(info(d.lookup(id)));
    }
    res.once("close",close);
    waiting.add(wake);
  }
  // Resolve a single explicit resume through the regular Play/Control routes
  // before profile attribution. Never queue the POST or retry an uncertain send.
  function middleware(/** @type {any} */ req, /** @type {any} */ res, /** @type {Function} */ next) {
    // The app receives Roon's zone events even when a separate worker owns the audio.
    if (req.method === "GET" && req.path === "/api/phone/now" && req.query.watch === "1") {
      res.locals.phoneChanges = waiting;
    }
    // A home-screen shortcut plays by GET, and names the zone.
    if (req.method === "GET" && /^\/api\/shortcut\/play-/.test(req.path)) d.queued?.(String(req.query?.zone || ""));
    if (req.method !== "POST") return next();
    const b = req.body || {};
    if (req.path === "/api/phone/hello" && b.startup === true) {
      const json = res.json.bind(res);
      res.json = (/** @type {any} */ data) => {
        if (res.statusCode === 200 && data?.device_id === b.device_id) {
          changed();
          data = {...data,...info(d.lookup(data.device_id))};
          // A paused stream replay would bypass the newer car preview.
          if (data.preview?.from_home && data.open?.play === false) data.open = null;
        }
        return json(data);
      };
    }
    if (req.path === "/api/phone/resume-play") {
      const z = d.lookup(b.device_id);
      if (!z || !/^[a-f0-9]{32}$/.test(b.link_id) || !d.current(b.device_id,b.link_id)) {
        console.log("[command] a phone's Play not sent: " + (z ? "its link to Rouen was replaced" : "the phone is not in Roon yet"));
        return res.status(409).json({refresh:true});
      }
      const saved = d.preview(z.zone_id);
      const np = saved?.now_playing || { ...z.now_playing, seek_position: phoneNow(z).seek };
      const t = np?.three_line || np;
      if (!["paused","stopped"].includes(z.state) || !t?.line1 || !t.line3 ||
          t.line1 !== b.title || (t.line2 || "") !== b.artist || t.line3 !== b.album ||
          (np.image_key || "") !== b.image || !Number.isFinite(b.position) ||
          Math.abs(np.seek_position * 1000 - b.position) > 1500 || !Number.isFinite(np.seek_position)) {
        // Mounted before the request log: without this line a Play that reached no one left no trace (2026-12-29).
        console.log("[command] a phone's Play not sent: " + (["paused","stopped"].includes(z.state) ? "another song or position is selected" : "the zone is " + z.state));
        return res.status(409).json({refresh:true});
      }
      req.url = saved ? "/api/play" : "/api/phone/control";
      req.body = saved || {device_id:b.device_id,link_id:b.link_id,op:"play"};
    }
    resolve(req,res,() => {
      const body = req.body || {};
      if (req.path === "/api/pause-all") d.pausingAll?.();
      const field = PLAY_ROUTES.get(req.path);
      // Radio's switch adds to what is there.
      if (field && req.path !== "/api/radio" && !["queue","play_next"].includes(body.kind) && !d.restores?.(body)) {
        const phone = d.queued?.(String(body[field] || ""));
        // Other music chosen while a saved queue is being restored there: the restore must not follow it.
        if (phone) d.cancel(phone);
      }
      if ((["/api/play","/api/play-track","/api/playlist/play","/api/play-multi"].includes(req.path) && body.kind === "play_now") ||
          (req.path === "/api/control" && ["play","playpause"].includes(body.command))) d.play(body.zone_or_output_id);
      next();
    });
  }
  return { changed, middleware, resume };
}

/** @param {any} d */
function restoreHandler(d) {
  return async (/** @type {number} */ offset, /** @type {string} */ zoneId, /** @type {any} */ body) => {
    if (!d.recovery().reserved(offset)) return null;
    await d.ensure();
    let result;
    try { result = await d.recovery().restore(d.viewer(),zoneId,body); }
    catch (err) {
      // The phone is told only that it failed: without this line four refused Plays left no reason (2026-12-31).
      console.warn("[continue] a saved session not started: " + err.message);
      throw err;
    }
    d.changed();
    return result;
  };
}

module.exports = { destination, startup, restoreHandler };
