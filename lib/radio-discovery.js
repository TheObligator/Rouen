// @ts-check
"use strict";

const { collectSmartCandidates, rankSmartCandidates } = require("./smart-picks/rank");
const { generated } = require("./radio-ai");
const { choose, DAY } = require("./radio-tuning");

function createDiscovery(d) {
  const blocked = new Set(d.blocks());
  const allowed = a => !blocked.has(d.key(a));
  const offers = new Map();
  const busy = new Set();

  async function discover(zone, tune, expired) {
    const profile = d.profile(zone);
    if (!profile || !d.ready()) return null;
    const seeds = d.seeds(profile).slice(0, 4);
    const names = new Map();
    for (const seed of seeds) {
      if (expired()) return null;
      if (names.size >= 2 && !d.cachedSeed?.(seed.name)) break;
      const id = await d.mbid(seed.name);
      if (id) names.set(id, seed.name);
    }
    if (!names.size || expired()) return null;
    const rows = await d.similar([...names.keys()]);
    const excluded = d.excluded(profile);
    const flagged = new Set(rows.filter(r => generated(r?.comment) || generated(r?.name)).map(r => r.mbid));
    const candidates = collectSmartCandidates(rows, names, d.canon)
      .filter(c => !flagged.has(c.mbid) && !excluded.has(c.canon) && !d.library().has(c.canon));
    const ranked = rankSmartCandidates(candidates, tune.distance / 25);
    const shortlist = ranked.slice(0, 8);
    for (let i = 0; i < 3 && shortlist.length; i++) {
      const [c] = shortlist.splice(Math.floor(Math.random() * shortlist.length), 1);
      if (expired()) return null;
      if (await d.flagged(c.mbid)) continue;
      if (expired()) return null;
      const a = await d.resolve(c.name);
      if (!a?.title || generated(a.title) || generated(a.artist) || d.canon(a.artist || c.name) !== c.canon || d.library().has(c.canon)) continue;
      const pick = { title: a.title, subtitle: a.artist || c.name, offset: -1, service: a.service };
      if (!allowed(pick) || d.memory().playedAt(d.key(pick))) continue;
      return pick;
    }
    return null;
  }

  async function pick(zone, libraryOnly = false, omit = "") {
    const tune = d.tune();
    const all = await d.pool();
    const pool = omit ? all.filter(a => d.key(a) !== omit) : all;
    if (!libraryOnly && tune.discovery && pool.length && Math.random() * 100 < tune.discovery) {
      let timer, expired = false;
      try {
        const fresh = await Promise.race([discover(zone, tune, () => expired), new Promise(resolve => {
          timer = setTimeout(() => resolve(null), 4500);
        })]);
        if (fresh && allowed(fresh)) {
          offers.set(d.key(fresh), fresh.service);
          if (offers.size > 256) offers.delete(offers.keys().next().value);
          return fresh;
        }
      } catch (e) { console.warn("[radio] discovery unavailable", e.message); }
      finally { expired = true; clearTimeout(timer); }
    }
    const np = d.zone(zone)?.now_playing;
    const lines = np?.three_line || np;
    const seed = (tune.fans || tune.genre) && lines?.line3 && d.find(lines.line3, lines.line2 || "");
    const recent = tune.heardDays ? d.recent(Date.now() - tune.heardDays * DAY) : new Set();
    return choose(blocked.size ? pool.filter(allowed) : pool, seed || (lines?.line2 && { subtitle: lines.line2 }), tune, {
      memory: d.memory(), key: d.key, genres: d.genres, heard: a => recent.has(d.listenKey(a)),
      similar: async name => { const id = await d.mbid(name); return id ? d.similar([id]) : []; },
    });
  }

  function block(album) {
    const key = d.key(album);
    if (blocked.has(key)) return;
    if (!d.save([...blocked, key])) throw new Error("Could not save exclusion");
    blocked.add(key);
  }

  const albumOf = item => ({ title: item?.three_line?.line3, subtitle: item?.three_line?.line2 });
  function advance(zone, next, command = "stop") {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Transport timeout")), 8000);
      const done = err => {
        clearTimeout(timer);
        if (err) reject(new Error(String(err)));
        else resolve(true);
      };
      if (next) d.transport().play_from_here(zone, next.queue_item_id, done);
      else d.transport().control(zone, command, done);
    });
  }

  async function act(body) {
    const { zone, action, title, artist } = body;
    if (typeof title !== "string" || !title.trim() || typeof artist !== "string" || !artist.trim() ||
        title.length > 1000 || artist.length > 1000) throw new Error("Album and artist required");
    const album = { title, subtitle: artist };
    if (action === "block") { block(album); return; }
    if (!["skip", "remove", "ban"].includes(action) || !d.zone(zone) || busy.has(zone)) throw new Error("Zone unavailable");
    busy.add(zone);
    try {
      const playing = d.zone(zone)?.now_playing;
      if (d.key(albumOf(playing)) !== d.key(album)) throw new Error("Album changed");
      if (action === "ban") {
        const song = body.song, itemId = playing.queue_item_id;
        const current = () => {
          const now = d.zone(zone)?.now_playing;
          return now?.three_line?.line1 === song && now.queue_item_id === itemId &&
            d.key(albumOf(now)) === d.key(album);
        };
        if (typeof song !== "string" || !song.trim() || song.length > 1000 || !current()) throw new Error("Song changed");
        const result = await d.marks.banTrack(title, artist, song, current);
        if (!result.ok) throw new Error(result.error);
        if (current()) await advance(zone, null, "next");
        return;
      }
      const image = playing?.image_key;
      const same = item => d.key(albumOf(item)) === d.key(album) ||
        (image && item?.image_key === image && albumOf(item).title === title);
      const current = () => same(d.zone(zone)?.now_playing);
      if (!current()) throw new Error("Album changed");
      let queue = await d.queue(zone, 500);
      if (!same(queue[0])) throw new Error("Queue changed");
      if (action === "remove") {
        const record = image && d.byImage(image, title);
        block(record || album);
      }
      if (queue.every(same) && (action === "skip" || d.active(zone))) {
        if (d.active(zone)) await d.append(zone);
        else {
          const candidate = await pick(zone, true, d.key(album));
          if (!candidate || !current()) throw new Error("No next album");
          await d.playAlbumByOffset(candidate.offset, zone, "queue", null,
            { title: candidate.title, subtitle: candidate.subtitle },
            () => current() && allowed(candidate) && !d.active(zone));
        }
        for (let attempt = 0; attempt < 5; attempt++) {
          queue = await d.queue(zone, 500);
          if (!queue.every(same)) break;
          await new Promise(resolve => { setTimeout(resolve, 300); });
        }
      }
      if (!current() || !same(queue[0])) throw new Error("Album changed");
      const next = queue.find(item => !same(item));
      if (next && (!albumOf(next).title || next.queue_item_id == null)) throw new Error("Incomplete queue");
      if (!next && (action === "skip" || d.active(zone))) throw new Error("Waiting for next album");
      if (action === "remove") {
        const ids = queue.slice(1).filter(same).map(item => item.queue_item_id);
        while (ids.length) {
          if (!current() || !(await d.remove(zone, ids.splice(0, 100)))?.ok) throw new Error("Queue edit failed");
        }
      }
      if (!current()) return;
      await advance(zone, next);
    } finally { busy.delete(zone); }
  }
  function routes(app) {
    app.post("/api/radio/album", async (req, res) => {
      try {
        const b = req.body || {};
        if (b.action === "service") return res.json({ service: offers.get(d.key({ title: b.title, subtitle: b.artist })) || null });
        await act(b);
        res.json({ ok: true });
      } catch (e) { res.status(409).json({ error: e.message }); }
    });
  }
  return { pick, allowed, routes, act };
}
module.exports = { createDiscovery };
