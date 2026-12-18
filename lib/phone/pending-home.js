// @ts-check
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const DAY = 24 * 60 * 60 * 1000;
const active = z => z && (z.state === "playing" || z.state === "loading");
const identity = z => {
  const n = z.now_playing || {};
  return createHash("sha256").update(JSON.stringify([
    n.three_line || n.two_line || n.one_line, n.length, z.queue_items_remaining
  ])).digest("hex");
};

// Keep one pending arrival per phone, outside the settings returned to clients.
// A restart can rejoin the same software player using its stable device ID.
function homeStorage(dir) {
  const file = path.join(dir, "pending-home.json");
  const target = path.join(dir, "handoff-home.txt");
  function read(name, fallback) {
    try { return fs.readFileSync(name,"utf8").trim(); }
    catch (e) { if (e.code !== "ENOENT") console.warn("[handover] could not read " + path.basename(name)); return fallback; }
  }
  return {
    get name() { return read(target, ""); },
    load() {
      try { const rows = JSON.parse(read(file, "[]")); return Array.isArray(rows) ? rows : []; }
      catch { console.warn("[handover] invalid pending arrivals"); return []; }
    },
    save(rows) {
      try {
        fs.mkdirSync(dir,{recursive:true});
        fs.writeFileSync(file+".tmp", JSON.stringify(rows), {mode:0o600});
        fs.renameSync(file+".tmp",file);
      } catch { console.warn("[handover] could not persist pending arrivals"); }
    }
  };
}

function createPendingHome(d) {
  const now = d.now || Date.now;
  const pending = new Map();
  const working = new Set();
  const departed = new Map();
  function away(id) {
    if (cancel(id)) departed.set(id, now()+60000);
  }
  function leaving(id) {
    const until = departed.get(id);
    departed.delete(id);
    return cancel(id) || until > now();
  }
  const storage = d.storage;
  const target = () => d.prefs().homeZone || storage?.name || "";
  function find(zones, key = target()) {
    const matches = zones.filter(z => d.prefs().homeZone ? z.zone_id === key : z.display_name === key);
    return matches.length === 1 ? matches[0] : null;
  }
  const save = () => storage?.save([...pending.values()]);
  function cancel(id) {
    if (!pending.delete(id)) return false;
    save();
    return true;
  }
  for (const entry of storage?.load() || []) {
    if (entry?.until > now() && entry.key === target() && d.prefs().in && entry.device?.device_id === entry.id)
      pending.set(entry.id, entry);
  }
  function begin(id) {
    if (working.size) return false;
    departed.delete(id);
    // There is one configured home destination. Latest arrival wins.
    for (const previous of pending.keys()) cancel(previous);
    return true;
  }
  function wait(id, phone) {
    const dev = d.devices.list().find(p => p.device_id === id);
    if (!dev || !target()) return false;

    pending.set(id, {id, key:target(), source:phone.zone_id, track:identity(phone),
      pausingUntil:active(phone) ? now()+5000 : 0, until:now()+DAY, device:{device_id:id, name:dev.name, quality:dev.quality}});
    save();
    d.log("waiting for the default home zone");
    return true;
  }
  function valid(entry) {
    return d.prefs().in && entry.key === target() && now() < entry.until;
  }
  // The first subscription after reconnect can be stopped and empty while
  // Roon loads the queue. Keep the original fingerprint through that gap.
  function ready(e, z) {
    if (e.emptyUntil && now() >= e.emptyUntil) { cancel(e.id); return false; }
    if (!active(z)) e.pausingUntil = 0;
    if (z.state === "stopped" && !z.now_playing && !z.queue_items_remaining) {
      e.emptyUntil ||= now() + 30000;
      return false;
    }
    delete e.emptyUntil;
    if (identity(z) !== e.track || (z.outputs || []).length > 1 || (active(z) && !(now() < e.pausingUntil))) {
      cancel(e.id);
      return false;
    }
    return !active(z);
  }
  // Observe brief changes too, even if both play and pause fall between polls.
  function changed(z) {
    for (const e of pending.values()) {
      if (working.has(e.id)) continue;
      if (z.zone_id === e.source) ready(e,z);
      if (active(z) && (z.zone_id === e.key || z.display_name === e.key)) cancel(e.id);
    }
  }
  async function check(e, homes) {
    if (working.has(e.id)) return;
    const to = find(homes,e.key);
    if (!valid(e) || active(to)) { cancel(e.id); return; }
    const device = d.devices.list().find(p => p.device_id === e.id);
    if (!device || device.online === false) { d.devices.hello(device || e.device); return; }
    const from = d.zones()[e.source];
    if (!from || !ready(e,from)) return;
    if (!to || to.zone_id === e.source || (to.outputs || []).length > 1 ||
        !["paused","stopped"].includes(to.state) || !["paused","stopped"].includes(from.state)) return;
    if (e.nextTry > now()) return;
    working.add(e.id);
    try {
      const err = await d.move(e.source,to.zone_id);
      if (err) {
        // The output may still be initialising. Back off without moving a changed queue.
        e.nextTry = now()+30000;
        d.log("pending transfer refused; will recheck");
        return;
      }
      if (pending.get(e.id) !== e) return;
      cancel(e.id);
      await d.hold(to.zone_id, () => {
        const current = d.zones()[to.zone_id];
        return current && identity(current) === e.track;
      });
      d.log("pending home queue transferred and paused");
    } finally { working.delete(e.id); }
  }
  return {target,find,begin,wait,cancel,changed,away,leaving,
    occupied: () => pending.size > 0 || working.size > 0,
    pinned: id => pending.has(id) && valid(pending.get(id)),
    tick: homes => Promise.all([...pending.values()].map(e => check(e, homes))),
    recheck: () => { for (const e of pending.values()) if (!valid(e)) cancel(e.id); }
  };
}
module.exports = { createPendingHome, homeStorage };
