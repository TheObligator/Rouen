// @ts-check
"use strict";
/*
 * covers.js — cover art: the memory cache, the disk store of tile masters, its prewarm, and GET /api/image/:image_key.
 * Moved out of index.js in 2.0.9 unchanged but for where a cover comes from (dev/design/native-remote.md §18.2):
 * your server itself first, by its own key, from its own web server (lib/roon-direct/images.js), as its apps fetch
 * them; the official API's image service when the server's own way fails or the cover has no key of the server's.
 *
 * A key is either the server's own (eight letters a–z, what its protocol names an Image by) or the official API's
 * (each library album's image_key). The library view pairs the two for each album it matched (`albumIndex.covers`,
 * server's → official's, native-remote.md §12.17), so either can be served either way.
 *
 *   GET /api/image/:image_key?size=N     N 64–1200 (400 if not given): the cover, cached for a week
 */
const fs = require("fs");
const path = require("path");
const { createImageLru } = require("./image-lru");
const { isNativeKey } = require("./roon-direct/images");

const { createHash } = require("node:crypto");
const PREWARM_ART_SIZE = 500;
// Wall/Home tiles ask for 300-500px depending on device DPR (see TILE_IMG_SIZE
// in app.js). The whole band is served from ONE 500px "tile master" per album
// — one LRU entry and one disk file instead of a near-identical copy per size.
// Smaller asks (96px display backdrop, 120px queue rows) stay on the exact-size
// Core path: shipping them 500px bytes would be ~10x the transfer for art that
// renders at thumbnail size.
const TILE_BAND_MIN = 300;

/**
 * @typedef {{ content_type: string, body: Buffer }} Picture
 * @param {{ dir: string, core: () => any, connected: () => boolean, indexBuilt: () => boolean,
 *           index: () => { albums: Array<{ image_key?: string | null }>, builtAt: any, covers?: Map<string, string> | null },
 *           official: (key: string, opts: any) => Promise<Picture>,
 *           native: () => { fetch: (key: string, size: number) => Promise<Picture> } | null,
 *           debug?: boolean, log?: (line: string) => void, gapMs?: number }} d
 *   dir: the disk store (data/art-cache); core: the paired Core, for the official image service; connected: whether Rouen
 *   reaches the server, with the extension or without it (native-remote.md §19.24), for the prewarm; official: the
 *   official image service (browse.js getImage); native: the server's own images, or null when its address isn't known
 */
function createCovers(d) {
  const log = d.log || ((/** @type {string} */ line) => { console.log(line); });
  const gapMs = d.gapMs === undefined ? 100 : d.gapMs;
  // In-memory LRU for scaled cover art (lib/image-lru.js, moved out in 2.0.6-t21).
  const imageLru = createImageLru(64 * 1024 * 1024);   // ~64 MB ≈ 1500+ thumbnails

  // Disk-backed thumbnail store on the data volume — survives restarts, unlike
  // the in-memory LRU above. Holds ONE "tile master" per album (500px JPEG, the
  // largest size the wall tiles ever request) written by the prewarm pass that
  // runs after every library sync. /api/image serves it for any tile-sized
  // request (≤500px); bigger art (album view 800px, share card 1000px) still
  // goes to the Core on a memory miss. image_key changes when the art changes,
  // so disk entries never go stale — a rebuild prunes keys that left the index.
  const ART_DIR = d.dir;
  try { fs.mkdirSync(ART_DIR, { recursive: true }); } catch (e) {
    console.error("[art] cannot create art-cache dir:", /** @type {Error} */ (e).message);
  }
  // image_key is an opaque Roon string — base64url is filesystem-safe AND
  // injective (an escape-based mapping like encodeURIComponent + '%'→'_' can
  // collide two distinct keys onto one file, serving the wrong album's art).
  const artFileName = (/** @type {string} */ imageKey) => Buffer.from(String(imageKey)).toString("base64url") + ".jpg";
  const artFilePath = (/** @type {string} */ imageKey) => path.join(ART_DIR, artFileName(imageKey));

  // Atomic write: readers race the prewarm on exactly the files it's writing
  // (the wall is first opened while the post-build prewarm runs). A plain
  // writeFile is truncate-then-append, so a concurrent read returns a torn JPEG
  // that would then be cached immutable for a week. Write-to-temp + rename makes
  // the file appear fully-formed or not at all.
  let artTmpSeq = 0;
  /** @param {string} imageKey @param {Buffer} body */
  async function writeArtFile(imageKey, body) {
    const dest = artFilePath(imageKey);
    // Unique tmp per write — two concurrent write-throughs for the same key must
    // not interleave into one tmp file (each rename lands a complete image).
    const tmp = dest + "." + (++artTmpSeq) + ".tmp";
    await fs.promises.writeFile(tmp, body);
    await fs.promises.rename(tmp, dest);
  }

  /** The official key for each of the server's own, and back, per pairing map (built once a map). */
  const backOf = new WeakMap();
  /** @param {string} officialKey @returns {string | null} */
  function serversKeyFor(officialKey) {
    const covers = d.index().covers;
    if (!covers) return null;
    let back = backOf.get(covers);
    if (!back) {
      back = new Map();
      for (const [own, off] of covers) if (!back.has(off)) back.set(off, own);
      backOf.set(covers, back);
    }
    return back.get(officialKey) || null;
  }
  /** The official key the library view paired with one of the server's own, or null. @param {string} key @returns {string | null} */
  function officialKeyFor(key) {
    const covers = isNativeKey(key) ? d.index().covers : null;
    return (covers && covers.get(key)) || null;
  }

  /**
   * A cover fitted to `size`: from the server itself by its own key, then the official image service by the official
   * key. Rejects when neither has it.
   * @param {string} key @param {number} size @returns {Promise<Picture & { via: "roon" | "official" }>}
   */
  async function fetchCover(key, size) {
    const own = isNativeKey(key) ? key : serversKeyFor(key);
    const native = own ? d.native() : null;
    /** @type {any} */
    let failed = null;
    if (native && own) {
      try { return Object.assign(await native.fetch(own, size), { via: /** @type {const} */ ("roon") }); } catch (e) { failed = e; }
    }
    const covers = d.index().covers;
    // A server's key with no twin is still offered to the official service by itself: it may know it.
    const official = isNativeKey(key) ? (covers && covers.get(key)) || key : key;
    if (!d.core()) throw failed || new Error("Not paired with a Roon Core yet");
    const pic = await d.official(official, { scale: "fit", width: size, height: size, format: "image/jpeg" });
    return Object.assign(pic, { via: /** @type {const} */ ("official") });
  }

  // Prewarm: fetch the tile master for every indexed album that doesn't have one
  // on disk yet. Kicked after each snapshot build (first pair, the library
  // watch's re-reads, manual Rescan) — "grab the thumbnails during sync" — so
  // wall scrolling never waits on the Core. Sequential with a small gap: art
  // shares the single multiplexed Core websocket with browse + transport, and a
  // burst here would head-of-line block the UI.
  let prewarmInFlight = false;
  let prewarmQueued = false;
  async function prewarm() {
    if (!d.connected() || !d.indexBuilt()) return;
    if (prewarmInFlight) {
      // A rebuild landed mid-prewarm: the running pass will abort on the builtAt
      // check below, but its kick has already fired — queue one re-run so the
      // NEW snapshot still gets warmed (otherwise it waits for the next rebuild).
      prewarmQueued = true;
      return;
    }
    prewarmInFlight = true;
    const snapshotAt = d.index().builtAt;
    try {
      // One directory listing serves both passes: prune tile masters whose
      // image_key left the index (art replaced / album removed), and remember
      // what's on disk so the fetch pass below doesn't stat once per album.
      const keep = new Set();
      for (const al of d.index().albums) { if (al.image_key) keep.add(artFileName(al.image_key)); }
      const onDisk = new Set();
      let pruned = 0;
      try {
        for (const f of await fs.promises.readdir(ART_DIR)) {
          if (keep.has(f)) { onDisk.add(f); continue; }
          // Failed unlink (permissions/locked): not counted as pruned, and safe
          // to ignore — a leftover file only costs disk and is retried next pass.
          try { await fs.promises.unlink(path.join(ART_DIR, f)); pruned++; } catch (e) { /* see above: retried next pass */ }
        }
      } catch (e) { /* readdir failed (dir missing) — nothing to prune */ }

      /** @type {string[]} */
      const todo = [];
      for (const al of d.index().albums) {
        if (!al.image_key) continue;
        if (onDisk.has(artFileName(al.image_key))) continue;
        todo.push(al.image_key);
      }
      if (!todo.length) {
        if (pruned) log("[art] prewarm: store current, pruned " + pruned + " stale thumbnails");
        return;
      }
      log("[art] prewarm: fetching " + todo.length + " album thumbnails" + (pruned ? " (pruned " + pruned + " stale)" : ""));
      let done = 0, failed = 0;
      for (const key of todo) {
        // A new snapshot or an unpair mid-run: stop — the queued re-kick (or the
        // next build) covers the new snapshot.
        if (!d.connected() || d.index().builtAt !== snapshotAt) break;
        try {
          if (fs.existsSync(artFilePath(key))) done++;
          else if ((await loadCover(key, key, PREWARM_ART_SIZE, true)).type === "image/jpeg") done++;
        } catch (e) { failed++; }   // missing art / Core blip — the next prewarm retries
        if (gapMs) await new Promise((r) => { setTimeout(r, gapMs); });
        if (done && done % 500 === 0) log("[art] prewarm: " + done + "/" + todo.length);
      }
      log("[art] prewarm complete: " + done + "/" + todo.length + " fetched" + (failed ? ", " + failed + " failed" : ""));
    } finally {
      prewarmInFlight = false;
      if (prewarmQueued) {
        prewarmQueued = false;
        prewarm().catch((e) => { if (d.debug) console.error("[art] prewarm re-run:", e.message); });
      }
    }
  }

  /** @typedef {{ body: Buffer, type: string, bytes: number, etag: string }} Entry */
  /** @type {Map<string, Promise<Entry>>} */
  const pending = new Map();

  /** Disk, Core and write-through are shared by the Shelf, the wall and the paced prewarm.
   * @param {string} key @param {string} storeKey @param {number} size @param {boolean} [warming] */
  async function loadCover(key, storeKey, size, warming = false) {
    const id = storeKey + "@" + size;
    const hit = imageLru.get(id);
    if (hit && !warming) return hit;
    const active = pending.get(id);
    if (active) return active;
    const job = (async () => {
      let body, type = "image/jpeg";
      if (size === PREWARM_ART_SIZE) {
        try { body = await fs.promises.readFile(artFilePath(storeKey)); }
        catch (e) { /* A cold master is fetched below. */ }
      }
      if (!body) {
        try {
          const pic = await fetchCover(key, size);
          body = pic.body;
          type = pic.content_type || type;
        } catch (e) {
          // Small Shelf fans can still use the prewarmed tile while disconnected.
          if (size >= TILE_BAND_MIN || d.core() || d.native()) throw e;
          body = await fs.promises.readFile(artFilePath(storeKey));
        }
        if (size === PREWARM_ART_SIZE && type === "image/jpeg") {
          try { await writeArtFile(storeKey, body); }
          catch (e) { if (warming) throw e; if (d.debug) console.error("[art] write-through:", e); }
        }
      }
      const etag = '"' + createHash("sha256").update(body).digest("base64url") + '"';
      const entry = { body, type, bytes: body.length, etag };
      if (!warming) imageLru.put(id, entry);
      return entry;
    })();
    pending.set(id, job);
    try { return await job; } finally { pending.delete(id); }
  }

  /** @param {any} app */
  function mount(app) {
    app.get("/api/image/:image_key", async (/** @type {any} */ req, /** @type {any} */ res) => {
      let size = parseInt(req.query.size || "400", 10);
      if (!Number.isFinite(size)) size = 400;   // ?size=abc must not poison keys / Core calls with NaN
      size = Math.max(64, Math.min(1200, size));
      const key = String(req.params.image_key);
      // A server's key whose album the library paired is stored under its official twin, the key prewarm keeps: one
      // copy of each cover, not a second one prewarm would prune and fetch again.
      const covers = isNativeKey(key) ? d.index().covers : null;
      const storeKey = (covers && covers.get(key)) || key;
      const tileBand = size >= TILE_BAND_MIN && size <= PREWARM_ART_SIZE;
      // Tile-band requests all canonicalize to the 500px master's cache entry.
      try {
        const entry = await loadCover(key, storeKey, tileBand ? PREWARM_ART_SIZE : size);
        res.set("Content-Type", entry.type);
        res.set("Cache-Control", "public, max-age=604800, immutable");
        if (entry.etag) res.set("ETag", entry.etag);
        res.send(entry.body);
      } catch (e) {
        // Unpaired, a miss may be the official service's to answer once paired: unavailable, not missing.
        res.status(d.core() ? 404 : 503).end();
      }
    });
  }

  return { mount, prewarm, fetchCover, officialKeyFor, PREWARM_ART_SIZE };
}

module.exports = { createCovers, PREWARM_ART_SIZE, TILE_BAND_MIN };
