// @ts-check
"use strict";
/*
 * radio-stock.js — a few albums by new artists found ahead of time for Random Album Radio's discovery (2.1.1-t81).
 *
 * Before, one was looked for only once radio needed an album, all of it in 4.5 s: two artists named on MusicBrainz
 * (a request a second, often a 503 or several seconds), who is like them (ListenBrainz), the AI screen (MusicBrainz
 * again) and the album (Roon's search). It never once got as far as the screen on the owner's server, and nothing
 * said so. Now it is looked for while the music plays, with no limit on time:
 *
 *   prepare(zone)     called as the zone reports; looks for more when fewer than STOCK are ready, RETRY_MS apart when
 *                     a look found too few (REST_MS after a site said "too many requests"). Cheap the rest of the time.
 *   take(zone, tune)  one that is ready, still allowed now; else a look, waited for WAIT_MS at most (it goes on after,
 *                     for the next pick). Null: radio picks from the library, and the log says why.
 *
 * What is ready is kept on disk (KEEP_MS), so a restart doesn't start again from nothing. Every album is screened
 * before it is kept: one whose screen couldn't answer is never offered.
 */
const { collectSmartCandidates, rankSmartCandidates } = require("./smart-picks/rank");
const { generated } = require("./radio-ai");

const STOCK = 3, WAIT_MS = 4500, LOOK_MS = 60 * 1000, RETRY_MS = 5 * 60 * 1000, REST_MS = 60 * 60 * 1000, KEEP_MS = 3 * 24 * 60 * 60 * 1000;
/** Artists of yours a look starts from; MusicBrainz names asked for in one look; candidates tried in one look. */
const SEEDS = 4, NAMES = 4, TRIES = 16;
/** Candidates are tried nearest first, but shuffled this many at a time, so radio isn't the same order every time. */
const WINDOW = 8;
/** Screens or searches failing in a row before a look gives up: the site is down, not the artist. */
const FAILS = 3;
/** Searches stay in Rouen's copy of the server's objects until the next connection: below this much room left, none is
 * made here, so Home's own search (search-streaming.js ROOM, the same) and adds keep theirs. */
const ROOM = 50000;
const NO_SEEDS = "no track by an artist in your library has been played through lately, so there is no artist to start from";
const NO_ROOM = "Rouen's connection to Roon is short of room until it next connects";

/** @param {any[]} list */
function shuffled(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** @typedef {{ title: string, subtitle: string, service: string, canon: string, distance: number, at: number }} Ready */

/**
 * @param {any} d  lib/radio-discovery.js's own, with `get` and `put` (the cache kept on disk), `room` (find.js) and `log`
 * @param {(album: any) => boolean} allowed  not removed from radio
 */
function createStock(d, allowed) {
  const now = d.now || Date.now, log = d.log || (() => {});
  /** @type {Map<string, Ready[]>} */
  const ready = new Map();
  /** @type {Map<string, Promise<string>>} */
  const looking = new Map();
  /** @type {Map<string, number>} */
  const nextLook = new Map(), retryAt = new Map(), restUntil = new Map();
  /** Candidates that gave no album, so the next look goes further out; started again when none is left. */
  const passed = new Set();
  /** Artists already handed to radio since the start: not found again before the play is noted. */
  const taken = new Set();
  /** Picks waiting for the first album a look finds. @type {Set<() => void>} */
  const waiting = new Set();

  /** @param {string} profile */
  function shelf(profile) {
    let list = ready.get(profile);
    if (!list) {
      const kept = d.get?.("radio-stock:" + profile, KEEP_MS);
      list = /** @type {Ready[]} */ (Array.isArray(kept) ? kept.filter(x => x && x.title && x.canon) : []);
      ready.set(profile, list);
    }
    return list;
  }
  /** @param {string} profile @param {Ready[]} list */
  function keep(profile, list) { ready.set(profile, list); d.put?.("radio-stock:" + profile, list); }

  /** Whether one may be offered now: things change between finding and playing. @param {Ready} x @param {any} tune @param {Set<string>} excluded */
  const good = (x, tune, excluded) => x.distance === tune.distance && now() - x.at < KEEP_MS && !taken.has(x.canon) &&
    !excluded.has(x.canon) && !d.library().has(x.canon) && allowed(x) && !d.memory().playedAt(d.key(x));

  /** Those a look starts from, by MusicBrainz id. @param {Array<{ name: string }>} seeds  your artists */
  async function starts(seeds) {
    const names = new Map();
    let asked = 0;
    for (const seed of shuffled(seeds)) {
      if (names.size >= SEEDS) break;
      if (!d.cachedSeed?.(seed.name) && ++asked > NAMES) continue;
      const id = await d.mbid(seed.name);
      if (id) names.set(id, seed.name);
    }
    return names;
  }

  const cramped = () => { const room = d.room?.() ?? null; return room !== null && room < ROOM; };

  /** One look: what it finds is kept as it is found. Answers why there is nothing more. @param {string} profile @param {any} tune */
  async function look(profile, tune) {
    if (cramped()) return NO_ROOM;
    const seeds = d.seeds(profile);
    if (!seeds.length) return NO_SEEDS;
    const names = await starts(seeds);
    if (!names.size) return "none of your artists could be identified on MusicBrainz";
    const rows = await d.similar([...names.keys()]);
    const excluded = d.excluded(profile);
    const flagged = new Set(rows.filter((/** @type {any} */ r) => generated(r?.comment) || generated(r?.name)).map((/** @type {any} */ r) => r.mbid));
    const have = new Set(shelf(profile).map(x => x.canon));
    const ranked = rankSmartCandidates(collectSmartCandidates(rows, names, d.canon).filter(c => !flagged.has(c.mbid) &&
      !excluded.has(c.canon) && !d.library().has(c.canon) && !taken.has(c.canon) && !have.has(c.canon)), tune.distance / 25);
    if (!ranked.length) return "no new artists like " + [...names.values()].join(", ");
    let open = ranked.filter(c => !passed.has(c.canon));
    if (!open.length) { passed.clear(); open = ranked; }
    const order = [];
    for (let i = 0; i < Math.min(open.length, TRIES); i += WINDOW) order.push(...shuffled(open.slice(i, i + WINDOW)));
    let fails = 0, why = "";
    for (const c of order.slice(0, TRIES)) {
      if (shelf(profile).length >= STOCK || fails >= FAILS) break;
      if (cramped()) return NO_ROOM;
      if (shelf(profile).some(x => x.canon === c.canon)) continue;   // two of one name on MusicBrainz
      let a;
      try {
        if (await d.flagged(c.mbid)) { passed.add(c.canon); continue; }
        a = await d.resolve(c.name);
      } catch (e) {
        // Not screened or not searched: never offered, and asked about again another time.
        why = /** @type {Error} */ (e).message;
        if (/** @type {any} */ (e).code === 429) throw e;
        fails++;
        continue;
      }
      fails = 0;
      const pick = a?.title ? { title: a.title, subtitle: a.artist || c.name, service: a.service, canon: c.canon, distance: tune.distance, at: now() } : null;
      if (!pick || generated(pick.title) || generated(pick.subtitle) || d.canon(pick.subtitle) !== c.canon || !good(pick, tune, excluded)) {
        passed.add(c.canon);
        continue;
      }
      keep(profile, [...shelf(profile), pick]);
      for (const tell of waiting) tell();
      log(`[radio] discovery ready: ${JSON.stringify(pick.title)} by ${JSON.stringify(pick.subtitle)}`);
    }
    return why || "no album could be found by the new artists tried";
  }

  /** A look, one at a time for a profile. Never rejects. @param {string} profile @param {any} tune @returns {Promise<string>} */
  function refill(profile, tune) {
    let p = looking.get(profile);
    if (!p && now() < (restUntil.get(profile) || 0)) return Promise.resolve("a streaming service asked Rouen to wait");
    if (!p) {
      p = look(profile, tune).catch(e => {
        if (e && e.code === 429) restUntil.set(profile, now() + REST_MS);
        return /** @type {Error} */ (e).message;
      }).then(why => {
        looking.delete(profile);
        // Nobody to start from asked no site anything: looked at again as soon as a track is over.
        if (why !== NO_SEEDS) retryAt.set(profile, now() + RETRY_MS);
        return why;
      });
      looking.set(profile, p);
    }
    return p;
  }

  /** The profile whose discoveries the zone plays, or why it has none. @param {string} zone */
  function whose(zone) {
    const profile = d.profile(zone);
    if (!profile) return { why: "the zone's listening counts for Guest" };
    return d.ready() ? { profile: String(profile) } : { why: "Roon's streaming search is not ready" };
  }

  /** What is still good on the shelf; the rest is dropped. @param {string} profile @param {any} tune */
  function sound(profile, tune) {
    const excluded = d.excluded(profile), all = shelf(profile), list = all.filter(x => good(x, tune, excluded));
    if (list.length !== all.length) keep(profile, list);
    return list;
  }

  /** Why the background look found nothing, said when it changes: silence hid a look that never began (2.1.1-t82). */
  /** @type {Map<string, string>} */
  const said = new Map();
  /** @param {string} zone @param {string} why */
  function say(zone, why) {
    if (why !== said.get(zone)) log("[radio] discovery not ready: " + why);
    said.set(zone, why);
  }

  /** @param {string} zone */
  function prepare(zone) {
    if (now() < (nextLook.get(zone) || 0)) return;
    nextLook.set(zone, now() + LOOK_MS);
    try {
      const tune = d.tune();
      if (!tune.discovery) return;
      const { profile, why } = whose(zone);
      if (!profile) { say(zone, String(why)); return; }
      if (looking.has(profile) || now() < (retryAt.get(profile) || 0) || sound(profile, tune).length >= STOCK) return;
      refill(profile, tune).then(reason => { if (shelf(profile).length) said.delete(zone); else say(zone, reason); });
    } catch (e) { say(zone, "it failed: " + /** @type {Error} */ (e).message); }
  }

  /** @param {string} zone @param {any} tune */
  async function take(zone, tune) {
    const { profile, why } = whose(zone);
    let reason = why;
    if (profile) {
      if (!sound(profile, tune).length) {
        /** @type {any} */
        let timer;
        /** @type {() => void} */
        let tell = () => {};
        const soon = new Promise(resolve => {
          timer = setTimeout(() => resolve("still looking"), WAIT_MS);
          tell = () => resolve("still looking");   // the first is enough: the look goes on for the rest
        });
        waiting.add(tell);
        reason = await Promise.race([refill(profile, tune), soon]);
        waiting.delete(tell);
        clearTimeout(timer);
      }
      const [first, ...rest] = sound(profile, tune);
      if (first) {
        taken.add(first.canon);
        keep(profile, rest);
        return { title: first.title, subtitle: first.subtitle, offset: -1, service: first.service };
      }
    }
    log("[radio] discovery had nothing ready, picking from the library: " + reason);
    return null;
  }

  return { prepare, take };
}

module.exports = { createStock, STOCK, RETRY_MS, LOOK_MS, WAIT_MS };
