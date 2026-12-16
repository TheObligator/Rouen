// @ts-check
"use strict";
/*
 * library-facets.js — the Library Focus's counts (/api/library/facets), moved out of index.js in 2.0.10-t3 with
 * behaviour unchanged (dev/quality.md, "Splitting the monoliths"), and the read of Roon's own Focus that its format
 * facets and the Shelf's Formats rest on since then (dev/design/shelf-focus.md §4):
 *   GET /api/library/facets            which focus values exist, with counts
 *   GET /api/debug/roon-format-sets    what the last read of Roon's Focus found, value by value; asks nothing
 *
 * Which focus values actually exist, with counts — so the sheet never offers a facet that would return nothing.
 * Counted through libFacetDefs(), the SAME table the filter selects through. A facet that counts one way and selects
 * another is worse than either being wrong on its own: the number promises something the list then fails to deliver,
 * and the user has no way to tell which half lied.
 */

/**
 * Each facet's values, counted over the albums, in the facet's order and cut to the chips shown.
 * @param {any[]} defs  libFacetDefs() @param {Iterable<any>} albums @param {{ chipMax: number, addedOrder: string[], addedOf: (al: any) => any }} o
 */
function facetValuesOf(defs, albums, o) {
  /** @type {Array<Map<string, number>>} */
  const counts = defs.map(() => new Map());
  const coverage = { decade: 0, genre: 0, label: 0, format: 0, added: 0 };
  for (const al of albums) {
    // Include known dates older than the largest window.
    if (o.addedOf(al) !== null) coverage.added++;
    for (let i = 0; i < defs.length; i++) {
      const values = defs[i].values(al);
      const id = defs[i].id;
      if (values.length && (id === "decade" || id === "genre" || id === "label" || id === "format")) coverage[id]++;
      for (const v of values) counts[i].set(v, (counts[i].get(v) || 0) + 1);
    }
  }
  const facets = defs.map((def, i) => {
    const m = counts[i];
    const n = (/** @type {string} */ v) => /** @type {number} */ (m.get(v));
    let values = [...m.keys()];
    if (def.order) {
      values = def.order.filter((/** @type {string} */ v) => m.has(v));
    } else if (def.sort === "numeric-desc") {
      values.sort((a, b) => parseFloat(b) - parseFloat(a));
    } else if (def.sort === "numeric-asc") {
      values.sort((a, b) => parseFloat(a) - parseFloat(b));
    } else if (def.sort === "none") {
      // Author-defined order — the "Added in the last" windows must read
      // shortest-first, which neither alphabetical nor by-count gives.
      values = (def.id === "added" ? o.addedOrder : values).filter((v) => m.has(v));
    } else {
      // Commonest first, then alphabetically — a 300-label list is only
      // usable if the labels you actually own are at the top.
      values.sort((a, b) => (n(b) - n(a)) || a.localeCompare(b));
    }
    const shown = values.slice(0, o.chipMax);
    const labelOf = (/** @type {string} */ v) => {
      if (typeof def.labels === "function") return def.labels(v);
      if (def.labels && def.labels[v]) return def.labels[v];
      return v;
    };
    return {
      id: def.id,
      label: def.label,
      // How many values exist versus how many are offered, so a truncated
      // list says it is truncated instead of looking complete.
      total_values: values.length,
      values: shown.map((v) => ({ value: v, label: labelOf(v), count: m.get(v) }))
    };
  }).filter((f) => f.values.length);
  return { facets, coverage };
}

/**
 * @param {any} app
 * @param {{ ready: () => boolean, ensureIndex: () => Promise<void>, albums: () => any[], defs: () => any[], chipMax: () => number,
 *           addedOrder: () => string[], addedOf: (al: any) => any,
 *           sourcesDerived: () => boolean, sourcesWhy: () => string, played: () => string[], hasPlays: () => boolean,
 *           formatSets: () => ({ status(): any } | null | undefined) }} d
 *   ready: paired with a Core, or the index built; formatSets: lib/roon-direct/format-sets.js, from native mode
 */
function mountLibraryFacets(app, d) {
  app.get("/api/library/facets", async (/** @type {any} */ req, /** @type {any} */ res) => {
    if (!d.ready()) return res.status(503).json({ error: "Not paired with Roon Core yet" });
    try {
      await d.ensureIndex();
      const defs = d.defs();
      const albums = d.albums();
      res.json({
        total: albums.length,
        ...facetValuesOf(defs, albums, { chipMax: d.chipMax(), addedOrder: d.addedOrder(), addedOf: d.addedOf }),
        // Whether the Local count was PROVED album-by-album from file tags, or
        // DERIVED from "no streaming service is connected, so there is nothing
        // else it could be". The sheet says which, because they mean different
        // things and one of them is exact. Never while Roon direct is in force: then the Core names them.
        sources_derived: d.sourcesDerived(),
        // Which fact the elimination rests on, so the sheet can say it: Roon's own
        // list of services, or (before that is read) the extension's.
        sources_derived_why: d.sourcesWhy(),
        played: d.played(),
        hasPlays: d.hasPlays()
      });
    } catch (e) {
      res.status(500).json({ error: /** @type {any} */ (e).message });
    }
  });

  app.get("/api/debug/roon-format-sets", (/** @type {any} */ req, /** @type {any} */ res) => {
    res.set("Cache-Control", "no-store");
    const f = d.formatSets();
    if (!f) return res.status(503).json({ error: "Native mode isn't available here." });
    res.json(Object.assign({ readOnly: true, design: "dev/design/shelf-focus.md §4" }, f.status()));
  });
}

module.exports = { mountLibraryFacets, facetValuesOf };
