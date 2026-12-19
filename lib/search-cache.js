// @ts-check
"use strict";
/*
 * search-cache.js — Precomputed artist/label indexes and revision-keyed query LRU for /api/search.
 * Eliminates repeated full-library artist/label walks and redundant sorts on Node's event loop.
 */

const CACHE_MAX = 64;

/**
 * @param {{
 *   normalize: (s: string) => string,
 *   scoreAlbum: (al: any, q: string, qTokens: string[], qJoined: string, singleChar: boolean) => number,
 *   withSource: (obj: any, al: any) => any,
 *   getAlbums: () => any[],
 *   getAlbumRev: () => string,
 *   getLabelsMap: () => Map<string, any>,
 *   getLabelsRev: () => string,
 * }} d
 */
function createSearchEngine(d) {
  let artistRev = "";
  /** @type {Array<{ name: string, n: string, count: number }>} */
  let artistList = [];

  let labelRev = "";
  /** @type {Array<{ display: string, norm: string, albumCount: number, logo_url: string | null }>} */
  let labelList = [];

  /** @type {Map<string, any>} */
  const cache = new Map();
  let cacheRev = "";

  function ensureArtists() {
    const rev = d.getAlbumRev();
    if (rev === artistRev) return artistList;
    const albums = d.getAlbums();
    /** @type {Map<string, { name: string, n: string, count: number }>} */
    const seen = new Map();
    for (const al of albums) {
      const names = al.artistNames;
      if (!names || !names.length) continue;
      for (const { name, n } of names) {
        const hit = seen.get(n);
        if (hit) hit.count++;
        else seen.set(n, { name, n, count: 1 });
      }
    }
    artistList = [...seen.values()];
    artistRev = rev;
    return artistList;
  }

  function ensureLabels() {
    const rev = d.getLabelsRev();
    if (rev === labelRev) return labelList;
    const map = d.getLabelsMap();
    /** @type {Array<{ display: string, norm: string, albumCount: number, logo_url: string | null }>} */
    const out = [];
    for (const [, entry] of map) {
      if (!entry.display) continue;
      out.push({
        display: entry.display,
        norm: d.normalize(entry.display),
        albumCount: entry.albums ? entry.albums.length : 0,
        logo_url: entry.logo_url || null,
      });
    }
    labelList = out;
    labelRev = rev;
    return labelList;
  }

  /** @param {string} key @param {() => any} compute */
  function cached(key, compute) {
    const rev = d.getAlbumRev() + "|" + d.getLabelsRev();
    if (rev !== cacheRev) { cache.clear(); cacheRev = rev; }
    if (cache.has(key)) {
      const val = cache.get(key);
      cache.delete(key);
      cache.set(key, val);
      return val;
    }
    const val = compute();
    cache.set(key, val);
    if (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return val;
  }

  /** @param {string} q */
  function searchLabels(q) {
    if (!q) return [];
    const list = ensureLabels();
    if (!list.length) return [];
    return cached("L:" + q, () => {
      const out = [];
      for (const item of list) {
        if (item.norm.includes(q)) out.push(item);
      }
      out.sort((a, b) => {
        const aq = a.norm.startsWith(q) ? 0 : 1;
        const bq = b.norm.startsWith(q) ? 0 : 1;
        return aq - bq || b.albumCount - a.albumCount;
      });
      return out.slice(0, 10).map(({ display, albumCount, logo_url }) => ({ display, albumCount, logo_url }));
    });
  }

  /** @param {string} q */
  function searchArtists(q) {
    if (!q) return [];
    const list = ensureArtists();
    if (!list.length) return [];
    return cached("A:" + q, () => {
      const out = [];
      for (const item of list) {
        if (item.n.includes(q)) out.push(item);
      }
      out.sort((a, b) => {
        const aq = a.n.startsWith(q) ? 0 : 1;
        const bq = b.n.startsWith(q) ? 0 : 1;
        return aq - bq || b.count - a.count;
      });
      return out.slice(0, 8);
    });
  }

  /** @param {string} query @param {number} limit */
  function searchAlbums(query, limit) {
    const q = d.normalize(query);
    if (!q) return [];
    return cached("B:" + limit + ":" + q, () => {
      const qTokens = q.split(" ").filter(Boolean);
      const qJoined = q.replace(/ /g, "");
      const singleChar = qJoined.length <= 1;
      const out = [];
      for (const al of d.getAlbums()) {
        const score = d.scoreAlbum(al, q, qTokens, qJoined, singleChar);
        if (score > 0) out.push({ al, score });
      }
      out.sort((a, b) =>
        b.score - a.score ||
        a.al.nTitle.localeCompare(b.al.nTitle) ||
        a.al.nArtist.localeCompare(b.al.nArtist)
      );
      return out.slice(0, limit).map(({ al, score }) => d.withSource({
        offset: al.offset,
        title: al.title,
        subtitle: al.subtitle,
        image_key: al.image_key,
        score,
      }, al));
    });
  }

  return { searchLabels, searchArtists, searchAlbums };
}

module.exports = { createSearchEngine };
