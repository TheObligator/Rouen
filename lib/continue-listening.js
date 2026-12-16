// @ts-check
"use strict";
const fs = require("node:fs");
const { randomInt } = require("node:crypto");

// Android Auto's existing Recently played client round-trips a signed Int
// album offset, title and subtitle. Reserve a separate range for resume rows.
const BASE = 1500000000;
const TTL = 24 * 60 * 60 * 1000;
const LIMIT = 40;
const text = s => String(s || "").trim().toLowerCase();
function track(item) {
  const l = item?.three_line;
  return l?.line1 && l.line3 ? { title:l.line1, artist:l.line2 || "", album:l.line3 } : null;
}
function same(a,b) {
  return !!a && !!b && text(a.title) === text(b.title) && text(a.album) === text(b.album)
    && (!a.artist || !b.artist || text(a.artist) === text(b.artist));
}

function createContinue(d) {
  const now = d.now || Date.now;
  const busy = new Set(), restoring = new Set();
  const saved = new Map();
  const sleep = d.sleep || (ms => new Promise(resolve => { setTimeout(resolve, ms); }));
  const file = d.file;
  let dirty = false;
  if (file && fs.existsSync(file)) {
    try {
      for (const s of JSON.parse(fs.readFileSync(file,"utf8"))) {
        if (s?.owner && s.at > now()-TTL && s.current) saved.set(s.owner,s);
      }
    } catch { console.warn("[continue] saved sessions unreadable"); }
  }
  function flush() {
    for (const [key,s] of saved) if (now()-s.at > TTL) { saved.delete(key); dirty = true; }
    if (!dirty || !file) return;
    try {
      fs.writeFileSync(file+".tmp", JSON.stringify([...saved.values()]), {mode:0o600});
      fs.renameSync(file+".tmp",file);
      dirty = false;
    } catch { console.warn("[continue] could not save sessions"); }
  }
  function position(s,z) {
    const pos = z.now_playing?.seek_position;
    if (Number.isFinite(pos) && pos >= 0 && s.seconds !== Math.floor(pos)) {
      s.seconds = Math.floor(pos);
      s.at = now();
      dirty = true;
    }
  }
  function observe(z) {
    const id = z.zone_id;
    if (busy.has(id) || d.pending(id)) return;
    const owner = d.owner(id);
    if (!owner) return;
    const prior = saved.get(owner);
    if (z.state === "stopped" && prior?.source === id && z.queue_items_remaining === 0) {
      saved.delete(owner); dirty = true; return;
    }
    const current = track(z.now_playing);
    if (!current || (z.state !== "playing" && z.state !== "paused")) return;
    const continuing = prior?.source === id && same(prior.current,current);
    // A paused zone rediscovered at startup must not replace newer listening.
    if (!continuing && z.state !== "playing") return;
    const s = continuing ? prior : {
      owner, source:id, phone: /^Rouen /.test(z.display_name || ""), current, at:now(), seconds:0, offset:randomInt(BASE,2100000000),
      image_key:z.now_playing.image_key || null, next:[],
    };
    s.length = z.now_playing.length || s.length || null;
    s.radio = d.radio.has(id);
    saved.set(owner,s);
    position(s,z);
    dirty = true;
    const count = z.queue_items_remaining;
    if (continuing && s.count === count) return;
    s.count = count;
    s.next = [];
    const revision = (s.revision || 0) + 1;
    s.revision = revision;
    // Never persist queue_item_ids: they belong to the original zone.
    d.queue(id,LIMIT).then(items => {
      if (saved.get(owner) !== s || s.revision !== revision || !same(track(items[0]),current)) return;
      for (const item of items.slice(1,LIMIT)) {
        const t = track(item);
        if (!t) break;
        s.next.push(t);
      }
      dirty = true;
    }).catch(() => {});
  }
  function checkpoint() {
    for (const s of saved.values()) {
      const z = d.zones()[s.source];
      if (z && same(s.current,track(z.now_playing))) position(s,z);
    }
    flush();
  }
  function gone(z) {
    for (const s of saved.values()) if (s.source === z.zone_id) {
      if (same(s.current,track(z.now_playing))) position(s,z);
      s.radio = d.radio.has(s.source);
      dirty = true;
    }
    flush();
  }
  function available(owner) {
    const s = saved.get(owner);
    return s && !d.zones()[s.source] && now()-s.at <= TTL && d.allowed(s.phone) ? s : null;
  }
  function row(owner) {
    const s = available(owner);
    if (!s) return null;
    const time = Math.floor(s.seconds/60)+":"+String(s.seconds%60).padStart(2,"0");
    return { offset:s.offset, title:"Continue listening", subtitle:s.current.title+" · "+time,
      image_key:s.image_key, resume:true };
  }

  // A preview is metadata only. Do not send any command to the Core until
  // Play, and recheck eligibility at the final browse action as well.
  function preview(owner, id) {
    const s = available(owner), z = d.zones()[id];
    if (!s || s.phone || !z || !d.isPhone(z) || busy.has(id) || restoring.has(owner) ||
        d.pending(id) || z.state !== "stopped" || z.now_playing || z.queue_items_remaining > 0) return null;
    return { ...row(owner), zone_or_output_id:id, kind:"play_now", preview:true,
      now_playing: {line1:s.current.title, line2:s.current.artist, line3:s.current.album,
        image_key:s.image_key, length:s.length || null, seek_position:s.seconds} };
  }
  async function restore(owner, id, request) {
    const s = available(owner), listed = row(owner);
    if (!s || request.offset !== s.offset || request.title !== listed.title ||
        request.subtitle !== listed.subtitle || request.kind !== "play_now") throw new Error("Refresh Recently played");
    const target = () => d.zones()[id];
    if (busy.has(id) || restoring.has(owner) || d.pending(id) || !target() || ["playing","loading"].includes(target().state))
      throw new Error("Select an idle zone to continue listening");
    if (request.preview && !preview(owner,id)) throw new Error("The phone queue changed");
    busy.add(id);
    restoring.add(owner);
    const deadline = now() + 15000;
    const ready = () => now() < deadline && available(owner) === s && !!target() && !d.pending(id) &&
      !["playing","loading"].includes(target().state) &&
      (!request.preview || (target().state === "stopped" && !target().now_playing && !(target().queue_items_remaining > 0)));
    let background = false;
    function finish() {
      busy.delete(id);
      restoring.delete(owner);
      if (target()) { if (target().state === "playing") observe(target()); d.refresh(id); }
    }
    try {
      const album = d.resolve(s.current);
      if (!album) throw new Error("The saved album isn't in your library");
      const tracks = await d.tracks(album);
      const matches = tracks.filter(t => text(t.title) === text(s.current.title));
      if (matches.length !== 1 || !ready()) throw new Error("The saved track or zone changed");
      const index = tracks.indexOf(matches[0]);
      await d.invoke(album,index,s.current,id,"play_now",ready);
      const active = () => !!target() && ["playing","loading"].includes(target().state)
        && same(track(target().now_playing),s.current) && !d.pending(id);
      // Do not seek a previous track while Roon is still opening the new one.
      for (let i=0; i<50 && !active(); i++) await sleep(100);
      if (!active()) throw new Error("Roon did not confirm the saved track");
      if (saved.get(owner) === s) { saved.delete(owner); dirty = true; flush(); }
      if (s.seconds > 0) {
        try { await d.seek(id,s.seconds); }
        catch { console.warn("[continue] seek unavailable, continuing from track start"); }
      }
      if (!active()) throw new Error("Playback changed during recovery");
      if (s.radio && d.radio.has(s.source)) d.follow(s.source,id);
      const rest = s.next.length || s.count === 1 ? s.next :
        tracks.slice(index+1,index+LIMIT).map(t => ({...s.current,title:t.title}));
      background = true;
      // Return to Android Auto as soon as the track is playing. Add the
      // remainder serially so actions cannot arrive out of album order.
      (async () => {
        for (const t of rest) {
          if (!active()) break;
          const a = d.resolve(t);
          if (!a) break;
          await d.invoke(a,0,t,id,"queue",active);
        }
      })().catch(() => console.warn("[continue] stopped restoring queue")).finally(finish);
      return {ok:true,action:"Continue listening",offset:album.offset};
    } finally {
      if (!background) finish();
    }
  }
  return { observe, gone, checkpoint, row, preview, restore, busy:id => busy.has(id), reserved:n => n >= BASE };
}
module.exports = { createContinue };
