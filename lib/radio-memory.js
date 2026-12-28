// @ts-check
"use strict";
// Radio history is shared across zones. Keep the retention window independent
// of the selected repeat gaps so lengthening one can use earlier plays.

const MAX_GAP = 1000;
const SIX_MONTHS_MS = 183 * 24 * 60 * 60 * 1000;

/**
 * @param {object} o
 * @param {Function} o.load   () → timestamp map, or { played, recent }
 * @param {Function} o.save   (timestamp map, ordered album keys) → void
 * @param {Function} [o.now]  ms clock
 * @param {number}   [o.windowMs] default six months
 */
function createRadioMemory(o) {
  const now = o.now || Date.now;
  const windowMs = o.windowMs || SIX_MONTHS_MS;
  const played = new Map();
  const data = o.load ? o.load() : null;
  const saved = Array.isArray(data?.recent) ? data.played : data;
  if (saved && typeof saved === "object") {
    for (const k of Object.keys(saved)) {
      const at = Number(saved[k]);
      if (k && Number.isFinite(at)) played.set(k, at);
    }
  }
  // Older files only know each album's latest add. New files retain repeats
  // and insertion order even when timestamps coincide or age out.
  const recent = (Array.isArray(data?.recent) ? data.recent.filter(k => typeof k === "string")
    : [...played.keys()].sort((a, b) => played.get(a) - played.get(b))).slice(-MAX_GAP);
  prune();

  // Entries past the window can never exclude anything again.
  function prune() {
    const cutoff = now() - windowMs;
    for (const [k, at] of played) if (at <= cutoff) played.delete(k);
  }
  function persist() {
    if (!o.save) return;
    const out = {};
    for (const [k, at] of played) out[k] = at;
    o.save(out, recent.slice());
  }

  /** When the radio last played this album, if inside the window; else null. */
  function playedAt(key) {
    if (!key) return null;
    const at = played.get(key);
    return at !== undefined && at > now() - windowMs ? at : null;
  }

  /** The radio has just played (or queued) this album. */
  function note(key) {
    if (!key) return;
    played.set(key, now());
    recent.push(key);
    if (recent.length > MAX_GAP) recent.shift();
    prune();
    persist();
  }

  /**
   * One album for the radio from `pool`.
   *   keyOf(al)   → the album's identity, as note() is given it
   *   heard(al)   → true when the user played it recently (the older, softer
   *                 preference: honoured when it can be, never a refusal)
   *   random()    → [0, 1)
   * Returns null only for an empty pool.
   */
  function pick(pool, keyOf, heard, random, mix = {}) {
    const rnd = random || Math.random;
    if (!Array.isArray(pool) || !pool.length) return null;
    const time = now();
    const albumMs = mix.albumMs ?? windowMs;
    // The most recent N adds are still waiting for N intervening albums.
    // Each enabled limit must still be pending for a repeat to be blocked.
    const positions = new Map();
    recent.forEach((key, i) => positions.set(key, recent.length - i - 1));
    function waiting(ms, count, at, gap) {
      return !!(ms || count) && (!ms || at > time - ms) && (!count || gap < count);
    }
    const blockedArtists = new Set();
    const entries = pool.map(album => {
      const artist = mix.artistOf?.(album);
      const key = keyOf(album);
      const at = playedAt(key) ?? -Infinity;
      const gap = positions.get(key) ?? Infinity;
      if (artist && waiting(mix.artistMs, mix.artistCount, at, gap)) blockedArtists.add(artist);
      return { album, artist, at, gap };
    });
    const available = entries.filter(x => !waiting(albumMs, mix.albumCount, x.at, x.gap));
    if (!available.length) return entries.reduce((a, b) =>
      a.at === b.at ? (a.gap >= b.gap ? a : b) : (a.at < b.at ? a : b)).album;
    const rested = available.filter(x => !blockedArtists.has(x.artist));
    const eligible = rested.length ? rested : available;
    const fresh = heard ? eligible.filter(x => !heard(x.album)) : [];
    const candidates = fresh.length ? fresh : eligible;
    let best = -1, picks = [];
    for (const { album, artist } of candidates) {
      const score = mix.score ? mix.score(album, artist) : 0;
      if (score > best) { best = score; picks = []; }
      if (score === best) picks.push(album);
    }
    return picks[Math.floor(rnd() * picks.length)];
  }

  return { playedAt, note, pick, size: () => played.size };
}

/**
 * The memory kept in a file (moved out of index.js in 2.1.1-t82).
 * @param {{ windowMs: number, read: () => string, write: (data: any) => void }} o  read throws when there is no file
 */
function fileRadioMemory(o) {
  return createRadioMemory({
    windowMs: o.windowMs,
    load: () => {
      try {
        const j = JSON.parse(o.read());
        return j && j.v === 1 ? (Array.isArray(j.recent) ? j : j.played) : null;
      } catch { return null; } // A missing or unreadable history starts empty.
    },
    save: (played, recent) => o.write({ v: 1, played, recent }),
  });
}

module.exports = { createRadioMemory, fileRadioMemory, SIX_MONTHS_MS, MAX_GAP };
