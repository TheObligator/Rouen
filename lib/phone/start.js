// @ts-check
"use strict";
const { phoneNow } = require("./routes");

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

/** Wait briefly during registration only. Never hold a playback request that could be cancelled.
 * @param {(device: string) => any} lookup @param {(zone: string) => any} preview */
function resume(lookup, preview) {
  return (/** @type {any} */ req, /** @type {any} */ res) => {
    res.set("Cache-Control","no-store");
    const id = String(req.query.device_id || "");
    let remaining = req.query.wait === "1" ? 16 : 0;
    function answer() {
      if (res.destroyed) return;
      const zone = lookup(id);
      if (!zone && remaining-- > 0) { setTimeout(answer, 75); return; }
      res.json({ phone_play:true, preview:zone ? preview(zone.zone_id) : null, zone:phoneNow(zone) });
    }
    answer();
  };
}

module.exports = { destination, resume };
