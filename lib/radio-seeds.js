// @ts-check
"use strict";
/*
 * radio-seeds.js — the artists of yours Random Album Radio's discovery starts from (2.1.1-t82).
 *
 * Until then they were Smart Picks' seeds alone. Those count albums played whole, and leave out the tracks of an album
 * sampled (dev/design/smart-picks.md §3.1), which suits a day's five picks. Whoever plays albums in order and skips a
 * track or stops before the end has none, and discovery nobody to start from. So the artists whose tracks were played through (95%, listening.md §3) come after them, the
 * most days played first, as Discover's do. Only the library's artists: one radio discovered and played is not a taste of
 * yours until you add it, or radio would go on from its own picks.
 */

/** How many artists a look may choose from, and how far back their plays are read. */
const MAX = 24, DAYS = 180;

/**
 * @param {{ library: () => Set<string>, smart: (profile: string) => Array<{ name: string, via?: string }>, never: (profile: string) => Set<string>,
 *   played: (profile: string, since: number, limit: number) => Array<{ name: string }>, canon: (name: string) => string, now?: () => number }} d
 *   library: the library's artists, by canon; smart: Smart Picks' seeds, Tune's in them; never: Tune's Never start from; played: who the profile plays, most first
 * @returns {(profile: string) => Array<{ name: string }>}
 */
function createSeeds(d) {
  return (profile) => {
    /** @type {Map<string, { name: string }>} */
    const out = new Map();
    const never = d.never(profile), library = d.library();
    /** @param {Array<{ name: string }>} list */
    const add = (list) => {
      for (const { name } of list) {
        const canon = d.canon(name);
        if (canon && out.size < MAX && !out.has(canon) && !never.has(canon)) out.set(canon, { name });
      }
    };
    // "owned": the library's most owned artists, Smart Picks' own top-up when there is no listening. Not a taste.
    add(d.smart(profile).filter((s) => s.via !== "owned"));
    add(d.played(profile, (d.now || Date.now)() - DAYS * 24 * 60 * 60 * 1000, Infinity).filter((a) => library.has(d.canon(a.name))));
    return [...out.values()];
  };
}

module.exports = { createSeeds, MAX, DAYS };
