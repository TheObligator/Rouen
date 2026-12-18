// @ts-check
"use strict";

const DAY = 86400000;
const days = [0, 1, 2, 3, 7, 14, 30, 60, 90, 183, 365];
const counts = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200, 250, 500, 750, require("./radio-memory").MAX_GAP];
const chances = Array.from({ length: 21 }, (_, i) => i * 5);
/** @type {Array<[string, string, number, number[]]>} */
const definitions = [
  ["albumDays", "Album gap by time", 183, days],
  ["albumCount", "Album gap by count", 0, counts],
  ["artistDays", "Artist gap by time", 0, days],
  ["artistCount", "Artist gap by count", 0, counts],
  ["heardDays", "Prefer music unheard for", 30, days],
  ["discovery", "New artist discovery", 0, chances],
  ["distance", "Discovery distance · 0% closest", 0, [0, 25, 50, 75, 100]],
  ["fans", "Similar listeners", 0, chances],
  ["genre", "Shared genre", 0, chances],
];
const fields = definitions.map(([key, title, initial, options]) => ({
  key, title, initial,
  options: options.map(value => ({
    value, title: options === chances || key === "distance" ? value + "%" : !value ? "Off" :
      options === counts ? (value === 1 ? "1 album" : value + " albums") : (value === 1 ? "1 day" : value + " days")
  }))
}));

function settings(input = {}) {
  return Object.fromEntries(fields.map(f => [f.key,
    f.options.some(o => o.value === input[f.key]) ? input[f.key] : f.initial]));
}

function addLayout(layout, values, zones, enabled, tune) {
  const sorted = Object.values(zones || {}).sort((a, b) =>
    (a.display_name || "").localeCompare(b.display_name || ""));
  if (!sorted.length) layout.push({ type: "label", title: "No zones visible yet — open the Roon app first." });
  for (const z of sorted) {
    const setting = "radio_" + z.zone_id;
    values[setting] = enabled.has(z.zone_id) ? "yes" : "no";
    layout.push({ type: "dropdown", title: z.display_name, setting,
      values: [{ title: "Off", value: "no" }, { title: "On — random album radio", value: "yes" }] });
  }
  layout.push({ type: "label", title: "All zones · Similar listeners uses MusicBrainz and ListenBrainz" });
  layout.push({ type: "label", title: "Repeats unlock when either days or albums pass, whichever comes first." });
  for (const f of fields) {
    const setting = "mix_" + f.key;
    values[setting] = String(tune[f.key]);
    layout.push({ type: "dropdown", title: f.title, setting,
      values: f.options.map(o => ({ title: o.title, value: String(o.value) })) });
  }
}

function createTuning(load, save) {
  const read = () => settings(load().radioMix || {});
  function write(next) {
    const store = load(), previous = store.radioMix;
    if (save({ radioMix: next })) return true;
    store.radioMix = previous;
    return false;
  }
  function applyRoon(vals, layout, dry) {
    const next = read();
    let changed = false;
    for (const f of fields) {
      const k = "mix_" + f.key;
      if (!(k in vals)) continue;
      const option = f.options.find(o => String(o.value) === vals[k]);
      if (!option) return false;
      if (next[f.key] !== option.value) changed = true;
      next[f.key] = option.value;
      layout.values[k] = vals[k];
    }
    return dry || !changed || write(next);
  }
  function routes(app, refresh) {
    app.get("/api/radio/mix", (req, res) => res.json({ fields, values: read() }));
    app.post("/api/radio/mix", (req, res) => {
      const data = req.body, next = settings(data || {});
      if (!data || Object.keys(data).length !== fields.length || fields.some(f => data[f.key] !== next[f.key]))
        return res.status(400).json({ error: "Invalid radio settings" });
      if (!write(next)) return res.status(500).json({ error: "Could not save radio settings" });
      refresh();
      res.json({ fields, values: next });
    });
  }
  return { read, applyRoon, routes, addLayout: (l, v, z, enabled) => addLayout(l, v, z, enabled, read()) };
}

const nameKey = s => String(s || "").trim().toLowerCase().normalize("NFC");

// A cold MusicBrainz lookup must never hold a draining queue open indefinitely.
async function neighbours(name, similar) {
  let timer;
  try {
    const rows = await Promise.race([similar(name), new Promise(resolve => {
      timer = setTimeout(() => resolve([]), 1800);
    })]);
    return new Set(rows.map(r => nameKey(r.name)).filter(Boolean));
  } catch {
    return new Set(); // Offline or no similarity data. Genre and random picks still work.
  } finally { clearTimeout(timer); }
}

async function choose(pool, seed, tune, deps, random = Math.random) {
  const { memory, key, genres, similar, heard } = deps;
  if (!pool.length) return null;
  const wantFans = seed?.subtitle && tune.fans && random() * 100 < tune.fans;
  const wantGenre = seed && tune.genre && random() * 100 < tune.genre;
  const matches = wantFans ? await neighbours(seed.subtitle, similar) : new Set();
  const tags = new Set(wantGenre ? genres(seed).map(nameKey).filter(Boolean) : []);
  return memory.pick(pool, key, tune.heardDays ? heard : null, random, {
    albumCount: tune.albumCount, artistCount: tune.artistCount,
    albumMs: tune.albumDays * DAY, artistMs: tune.artistDays * DAY,
    artistOf: album => nameKey(album.subtitle),
    score: (album, artist) => Number(matches.has(artist)) +
      Number(tags.size > 0 && genres(album).some(g => tags.has(nameKey(g))))
  });
}

// Both the Roon extension panel and Rouen must wait for the Core to release
// its radio. Only an explicit enable may start an idle, empty zone.
function setZone(id, enabled, done, ops) {
  function finish() {
    ops.persist();
    const radios = ops.report(id);
    done(radios);
    if (enabled && radios.own && !radios.roon) {
      try { ops.start(id); } catch { /* A later zone event retries the top-up. */ }
    }
  }
  function disable() {
    ops.active.delete(id);
    ops.forget(id);
  }
  if (!enabled) {
    disable();
    return finish();
  }
  ops.active.add(id);
  ops.release(id, () => {
    if (ops.report(id).roon) disable();
    finish();
  });
}

module.exports = { createTuning, choose, settings, setZone, DAY };
