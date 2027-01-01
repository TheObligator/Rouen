// @ts-check
"use strict";
const songClock = require("./phone/song-clock");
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
  const sleep = d.sleep || (ms => new Promise(resolve => { setTimeout(resolve, ms); }));
  const wake = new Map(), cancelled = new Set();
  function cancel(id) {
    if (!busy.has(id)) return;
    cancelled.add(id);
    wake.get(id)?.();
  }
  async function change(id) {
    let notify;
    const observed = new Promise(resolve => { notify = resolve; });
    wake.set(id,notify);
    try { await Promise.race([observed,sleep(100)]); }
    finally { wake.delete(id); }
  }
  // Roon can report the right title while the new output is still loading.
  // Retry only a definite refusal. An ambiguous timeout may already have sought.
  async function seekSaved(id, seconds, active) {
    const ready = () => d.zones()[id].state === "playing" && d.zones()[id].is_seek_allowed !== false;
    const until = now()+3000;
    for (let attempt=0; attempt<2 && active(); attempt++) {
      for (let i=0; i<30 && active() && !ready() && now()<until; i++) await change(id);
      if (!active()) return;
      if (!ready()) break;
      try { await d.seek(id,seconds); return; }
      catch (err) {
        if (attempt || err.message !== "SeekNotAllowed" || !active() || now()>=until) break;
        await change(id);
      }
    }
    console.warn("[continue] seek unavailable, continuing from track start");
  }
  // Roon says a phone that rejoins is stopped with nothing queued, then loads its queue without saying so. Only a Play
  // shows which it is. Any sign of a queue settles it: what Roon holds is never replaced by Rouen's copy of it.
  const joined = new Map();
  const held = id => { const z = d.zones()[id]; return !!z && (z.state !== "stopped" || !!z.now_playing || z.queue_items_remaining > 0); };
  const going = id => ["playing","loading"].includes(d.zones()[id]?.state);
  /** @param {string} id @param {number} tries  tenths of a second */
  async function resumeHeld(id, tries) {
    // A Play is sent once, so not before Roon has had time to load the queue.
    for (let i=0; i<15 && !cancelled.has(id) && !held(id) && now()-(joined.get(id) ?? 0) < 1500; i++) await change(id);
    if (cancelled.has(id)) return;
    let refused = false;
    d.play(id).catch(err => { refused = true; console.warn("[continue] Roon refused Play: " + err.message); });
    for (let i=0; i<tries && !cancelled.has(id) && !refused && d.zones()[id] && d.zones()[id].state !== "playing"; i++) await change(id);
  }
  const returns = d.away && require("./phone/return-queue").createReturnQueue(d,track,now);
  const saved = new Map();
  const phoneKey = (owner,id) => JSON.stringify([owner,id]);
  const phones = new Map();
  // Home sessions a phone's Play could not start. Its own queue plays instead, until that home zone plays again.
  const refused = new WeakSet();
  // An album only ever streamed is not in the library, and only a library album can be started again. Until the library
  // has been read nothing is known to be missing from it.
  const startable = s => d.libraryRead?.() === false || !!d.resolve(s.current);
  const file = d.file;
  let dirty = false;
  if (file && fs.existsSync(file)) {
    try {
      for (const s of JSON.parse(fs.readFileSync(file,"utf8"))) {
        if (s?.owner && s.current && (s.phone || s.at > now()-TTL)) {
          if (!s.phoneOnly && s.at > now()-TTL) saved.set(s.owner,s);
          if (s.phone) phones.set(phoneKey(s.owner,s.source),s);
        }
      }
    } catch { console.warn("[continue] saved sessions unreadable"); }
  }
  function flush() {
    for (const [key,s] of saved) if (now()-s.at > TTL) { saved.delete(key); dirty = true; }
    // Phone queues outlive the temporary cross-zone suggestion.
    if (!dirty || !file) return;
    try {
      fs.writeFileSync(file+".tmp", JSON.stringify([...sessions()].map(s => ({...s,phoneOnly:saved.get(s.owner)!==s}))), {mode:0o600});
      fs.renameSync(file+".tmp",file);
      dirty = false;
    } catch { console.warn("[continue] could not save sessions"); }
  }
  function sessions() { return new Set([...saved.values(), ...phones.values()]); }
  function position(s,z) {
    const pos = songClock.seconds(z);
    if (Number.isFinite(pos) && pos >= 0 && s.seconds !== Math.floor(pos)) {
      s.seconds = Math.floor(pos);
      s.at = now();
      dirty = true;
    }
  }
  function observe(z) {
    const id = z.zone_id;
    if (!joined.has(id)) joined.set(id,now());
    wake.get(id)?.();
    for (const s of saved.values()) if (s.home) {
      returns?.changed(s,z);
      if (!s.home) dirty = true;
    }
    if (busy.has(id) || d.pending(id)) return;
    const owner = d.owner(id);
    if (!owner) return;
    const key = phoneKey(owner,id);
    const latest = saved.get(owner);
    const prior = phones.get(key) || latest;
    // A reconnecting output reports an empty queue before its first Play.
    if (prior?.phone && prior.source === id && z.state === "stopped") return;
    if (z.state === "stopped" && prior?.source === id && z.queue_items_remaining === 0) {
      saved.delete(owner); dirty = true; return;
    }
    const current = track(z.now_playing);
    if (!current || (z.state !== "playing" && z.state !== "paused")) return;
    const continuing = prior?.source === id && same(prior.current,current);
    // A paused zone rediscovered at startup must not replace newer listening.
    const phone = d.isPhone?.(z) || /^Rouen /.test(z.display_name || "");
    if (!continuing && z.state !== "playing" && !(phone && !phones.has(key))) return;
    const s = continuing ? prior : {
      owner, source:id, phone, current, at:now(), seconds:0, offset:randomInt(BASE,2100000000),
      image_key:z.now_playing.image_key || null, next:[],
    };
    s.length = z.now_playing.length || s.length || null;
    s.radio = d.radio.has(id);
    // Follow only a confirmed continuation on this phone, never a session
    // superseded by listening on another zone.
    if (s.phone && prior === latest && prior?.source === id && prior.home) s.home = prior.home;
    if (s.phone && prior !== latest) delete s.home;
    if (s.phone) phones.set(key,s);
    if (z.state === "playing" || !saved.has(owner)) saved.set(owner,s);
    if (z.state === "playing") refused.delete(s);
    position(s,z);
    dirty = true;
    const count = z.queue_items_remaining;
    if (continuing && s.count === count) return;
    // A paused queue edit is newer than an earlier home session, even
    // when it leaves the song and position unchanged.
    if (continuing && s.phone && z.state === "paused") s.at = now();
    s.count = count;
    const limit = Number.isSafeInteger(count) ? Math.max(LIMIT,count + 1) : LIMIT;
    const revision = (s.revision || 0) + 1;
    s.revision = revision;
    // Never persist queue_item_ids: they belong to the original zone.
    d.queue(id,limit).then(items => {
      if ((saved.get(owner) !== s && phones.get(key) !== s) || s.revision !== revision || !same(track(items[0]),current)) return;
      const next = [];
      for (const item of items.slice(1,limit)) {
        const t = track(item);
        if (!t) break;
        next.push(t);
      }
      s.next = next;
      dirty = true;
      if (s.phone) flush();
    }).catch(() => {});
  }
  function checkpoint() {
    for (const s of saved.values()) if (s.home && returns) {
      returns.check(s,()=>saved.get(s.owner) === s).catch(() => {
        delete s.home;
        console.warn("[handover] could not verify the returning queue");
      }).finally(()=>{ if (!s.home) { dirty=true; flush(); } });
    }
    for (const s of sessions()) {
      const z = d.zones()[s.source];
      if (z && z.state !== "stopped" && same(s.current,track(z.now_playing))) position(s,z);
    }
    flush();
  }
  function gone(z) {
    joined.delete(z.zone_id);
    for (const s of sessions()) if (s.source === z.zone_id) {
      if (z.state !== "stopped" && same(s.current,track(z.now_playing))) position(s,z);
      s.radio = d.radio.has(s.source);
      dirty = true;
    }
    flush();
  }
  function available(owner) {
    const s = saved.get(owner);
    return s && !d.zones()[s.source] && now()-s.at <= TTL && d.allowed(s.phone) && startable(s) ? s : null;
  }
  function candidate(owner,id) {
    // saved follows the last zone that actually played. Reconnecting an
    // older paused phone does not make it the latest listening session.
    const s = available(owner);
    // The phone's own is offered even when it can't be started: Roon may still hold its queue (resumeHeld).
    return s && !s.phone && !refused.has(s) ? s : phones.get(phoneKey(owner,id));
  }
  const exact = (a,b) => same(a,b) && text(a.artist) === text(b.artist);
  function idleFor(s,z) {
    if (!z || !d.isPhone(z) || (z.outputs || []).length > 1) return false;
    if (z.state === "stopped" && !z.now_playing && !(z.queue_items_remaining > 0)) return true;
    if (s.phone || !["paused","stopped"].includes(z.state)) return false;
    const old = phones.get(phoneKey(s.owner,z.zone_id));
    return !!old && old.at < s.at && exact(old.current,track(z.now_playing)) &&
      Math.floor(songClock.seconds(z)) === old.seconds && z.queue_items_remaining === old.count &&
      old.count === old.next.length+1;
  }
  async function unchanged(s,z) {
    const old = phones.get(phoneKey(s.owner,z.zone_id));
    const items = await d.queue(z.zone_id,old.count+1);
    const expected = [old.current,...old.next];
    return items.length === expected.length && items.every((item,i)=>exact(track(item),expected[i]));
  }
  function row(owner, s = available(owner)) {
    if (!s) return null;
    const time = Math.floor(s.seconds/60)+":"+String(s.seconds%60).padStart(2,"0");
    return { offset:s.offset, title:"Continue listening", subtitle:s.current.title+" · "+time,
      image_key:s.image_key, resume:true };
  }

  // A preview is metadata only. Do not send any command to the Core until
  // Play, and recheck eligibility at the final browse action as well.
  function preview(owner, id) {
    const s = candidate(owner,id), z = d.zones()[id];
    if (!s || !idleFor(s,z) || busy.has(id) || restoring.has(owner) || d.pending(id)) return null;
    return { ...row(owner,s), zone_or_output_id:id, kind:"play_now", preview:true, from_home:!s.phone,
      now_playing: {line1:s.current.title, line2:s.current.artist, line3:s.current.album,
        image_key:s.image_key, length:s.length || null, seek_position:s.seconds} };
  }
  async function restore(owner, id, request) {
    const selection = () => request.preview ? candidate(owner,id) : available(owner);
    const s = selection(), listed = row(owner,s);
    if (!s || request.offset !== s.offset || request.title !== listed.title ||
        request.subtitle !== listed.subtitle || request.kind !== "play_now") throw new Error("Refresh Recently played");
    const target = () => d.zones()[id];
    if (busy.has(id) || restoring.has(owner) || d.pending(id) || !target() || ["playing","loading"].includes(target().state))
      throw new Error("Select an idle zone to continue listening");
    if (request.preview && !preview(owner,id)) throw new Error("The phone queue changed");
    busy.add(id);
    restoring.add(owner);
    const occupied = !!target().now_playing;
    const deadline = now() + 15000;
    const ready = () => !cancelled.has(id) && now() < deadline && selection() === s && !!target() && !d.pending(id) &&
      !["playing","loading"].includes(target().state) &&
      (!request.preview || (occupied === !!target().now_playing && idleFor(s,target())));
    // The phone's own queue, which Roon may still hold; and whether its copy was on its way to replacing it.
    const own = !!request.preview && s.phone && !occupied && !!d.play;
    const answer = {ok:true,action:"Continue listening",offset:s.offset};
    let background = false, sent = false, home;
    const send = () => {
      sent = ready();
      if (sent) d.newQueue?.(id);
      return sent;
    };
    function finish() {
      cancelled.delete(id);
      busy.delete(id);
      restoring.delete(owner);
      if (target()) { if (target().state === "playing") observe(target()); d.refresh(id); }
      const resumed = saved.get(owner);
      if (home && resumed?.phone && resumed.source === id && same(resumed.current,s.current)) {
        resumed.home = home;
        dirty = true;
        flush();
      }
    }
    try {
      if (request.preview && occupied && (!await unchanged(s,target()) || !ready()))
        throw new Error("The phone queue changed");
      if (own) {
        // The slowest opening logged took 6.2 s. With no album to go on with, wait as long as the Play is held for.
        await resumeHeld(id, d.resolve(s.current) ? 65 : 80);
        // A Pause, a skip or other music asked for meanwhile stands. An error would have the phone stop it.
        if (cancelled.has(id) || going(id)) return answer;
        if (held(id)) throw new Error("Roon has the phone's queue and didn't start it");
      }
      const album = d.resolve(s.current);
      if (!album) throw new Error("The saved album isn't in your library");
      const direct = d.directRestore?.();
      let tracks, index;
      if (direct) {
        ({tracks,index} = await direct(album.offset,-1,s.current.title,id,"play_now",null,
          {title:album.title,subtitle:album.subtitle},send));
      } else {
        tracks = await d.tracks(album);
        const matches = tracks.filter(t => text(t.title) === text(s.current.title));
        if (matches.length !== 1 || !ready()) throw new Error("The saved track or zone changed");
        index = tracks.indexOf(matches[0]);
        await d.invoke(album,index,s.current,id,"play_now",send);
      }
      const active = () => !cancelled.has(id) && !!target() && ["playing","loading"].includes(target().state)
        && same(track(target().now_playing),s.current) && !d.pending(id);
      // Do not seek a previous track while Roon is still opening the new one.
      for (let i=0; i<50 && !cancelled.has(id) && !active(); i++) await change(id);
      if (!active()) throw new Error("Roon did not confirm the saved track");
      // Keep the phone snapshot until playback supplies its replacement.
      if (saved.get(owner) === s) { saved.delete(owner); dirty = true; flush(); }
      if (s.seconds > 0) await seekSaved(id,s.seconds,active);
      if (!active()) throw new Error("Playback changed during recovery");
      if (s.source !== id && s.radio && d.radio.has(s.source)) d.follow(s.source,id);
      const rest = s.next.length || s.count === 1 ? s.next :
        tracks.slice(index+1,index+LIMIT).map(t => ({...s.current,title:t.title}));
      if (!s.phone && d.isPhone?.(target())) home = returns?.origin(s,target());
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
    } catch (err) {
      // Roon's queue showed after all, before the copy of it was sent.
      if (own && !sent && (cancelled.has(id) || going(id))) return answer;
      // Offering it again would refuse the next Play the same way. A Pause is not a refusal.
      if (request.preview && !s.phone && !cancelled.has(id)) refused.add(s);
      throw err;
    } finally {
      if (!background) finish();
    }
  }
  return { observe, cancel, gone, checkpoint, row, preview, restore, busy:id => busy.has(id), reserved:n => n >= BASE };
}
module.exports = { createContinue };
