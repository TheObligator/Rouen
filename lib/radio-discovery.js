// @ts-check
"use strict";

const { createStock } = require("./radio-stock");
const { choose, DAY } = require("./radio-tuning");

function createDiscovery(d) {
  const blocked = new Set(d.blocks());
  const allowed = a => !blocked.has(d.key(a));
  const offers = new Map();
  const busy = new Set();

  // Albums by new artists, found ahead of time (2.1.1-t81).
  const stock = createStock(d, allowed);

  async function pick(zone, libraryOnly = false, omit = "") {
    const tune = d.tune();
    const all = await d.pool();
    const pool = omit ? all.filter(a => d.key(a) !== omit) : all;
    if (!libraryOnly && tune.discovery && pool.length && Math.random() * 100 < tune.discovery) {
      try {
        const fresh = await stock.take(zone, tune);
        if (fresh) {
          offers.set(d.key(fresh), fresh.service);
          if (offers.size > 256) offers.delete(offers.keys().next().value);
          return fresh;
        }
      } catch (e) { console.warn("[radio] discovery unavailable", e.message); }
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
  return { pick, prepare: stock.prepare, allowed, routes, act };
}
module.exports = { createDiscovery };
