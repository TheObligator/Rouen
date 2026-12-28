// @ts-check
"use strict";
/*
 * artist-mbid.js — an artist's name → their MusicBrainz id (moved out of index.js in 2.1.1-t81), for Smart Picks' seeds,
 * Random Album Radio's discovery and similar listeners, and the wall display's photos.
 *
 * MusicBrainz often answers 503 when it is busy. Before 2.1.1-t81 any failure was remembered as "no such artist" until
 * Rouen restarted, so one busy minute left radio's discovery with no artist to start from. Now only an answer is
 * remembered (lookup-once.js), and an id found is kept between restarts too. A miss is kept only until one, as before.
 */
const { lookupOnce } = require("./lookup-once");

/** How long an id found is kept between restarts: they hardly ever change. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * @param {{ http: (url: string, headers: Record<string, string>, timeoutMs?: number) => Promise<any>, wait: () => Promise<void>, userAgent: string,
 *   normalize: (name: string) => string, quote: (name: string) => string, sameName: (a: string, b: string) => boolean,
 *   get: (key: string, ttlMs: number) => any, put: (key: string, value: any) => void, log?: (line: string) => void }} d
 *   wait: a turn in MusicBrainz's one-a-second queue; get, put: the cache kept on disk
 */
function createArtistMbid(d) {
  /** @type {Map<string, string | null>} */
  const known = new Map();
  const raw = (/** @type {unknown} */ x) => String(x || "").trim().toLowerCase();
  // normalize() strips non-Latin scripts to "": such a name is its own key, or they would all share one artist's id.
  const keyOf = (/** @type {string} */ name) => d.normalize(name) || raw(name);

  /** The id as already known, without asking: undefined when MusicBrainz would have to be asked. @param {string} name */
  function cached(name) {
    const key = keyOf(name);
    if (known.has(key)) return known.get(key);
    const kept = d.get("mbid:" + key, KEEP_MS);
    if (!kept || !kept.id) return undefined;
    known.set(key, kept.id);
    return /** @type {string} */ (kept.id);
  }

  /**
   * The artist's id; null when MusicBrainz knows none by that name, or could not answer this time.
   * @param {string} name @returns {Promise<string | null>}
   */
  async function find(name) {
    if (!name) return null;
    const have = cached(name);
    if (have !== undefined) return have;
    const key = keyOf(name);
    return lookupOnce(known, key, async () => {
      await d.wait();
      const q = encodeURIComponent(`artist:"${d.quote(name)}"`);
      let json;
      try { json = await d.http(`https://musicbrainz.org/ws/2/artist/?query=${q}&fmt=json&limit=5`, { "User-Agent": d.userAgent }); }
      catch (e) {
        if (d.log) d.log(`[mbid] ${JSON.stringify(name)}: ${/** @type {Error} */ (e).message}`);
        throw e;
      }
      const artists = Array.isArray(json && json.artists) ? json.artists : [];
      // MusicBrainz search is fuzzy and ALWAYS returns something — taking hit #1 blind gave the wall display photos of
      // a different act entirely for short names like Low, Air, Ash or Yes. Require the name to actually match. A name
      // that can't be canonicalised at all (坂本龍一) is compared as written, and only then given the top hit.
      const hit = artists.find((/** @type {any} */ a) => d.sameName(a.name, name)) ||
        artists.find((/** @type {any} */ a) => raw(a.name) === raw(name)) || (!d.normalize(name) ? artists[0] : null);
      const id = (hit && hit.id) || null;
      if (id) d.put("mbid:" + key, { id });
      return id;
    });
  }

  /** An artist's record with its tags, for radio's AI screen (radio-ai.js). Throws when it can't be had. @param {string} id */
  async function tags(id) {
    await d.wait();
    return d.http(`https://musicbrainz.org/ws/2/artist/${encodeURIComponent(id)}?inc=tags&fmt=json`, { "User-Agent": d.userAgent }, 12000);
  }

  return { find, cached, tags };
}

module.exports = { createArtistMbid };
