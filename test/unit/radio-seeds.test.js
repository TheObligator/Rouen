"use strict";
// The artists radio's discovery starts from (lib/radio-seeds.js, 2.1.1-t82). Smart Picks' seeds are empty for whoever
// plays albums in order but never one whole, and discovery then had nobody to start from.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSeeds, MAX } = require("../../lib/radio-seeds");
const { createListeningStore } = require("../../lib/listening/store");
const { playedArtists } = require("../../lib/newreleases");
const { scoreArtists, chooseSeeds } = require("../../lib/smart-picks/seeds");
let Database = null;
try { Database = require("better-sqlite3"); } catch { /* not built here: the database test is skipped */ }

const canon = s => s.toLowerCase();
const names = list => list.map(x => x.name);

test("THE one: an album played in order and left before its end gives its artist, where Smart Picks' seeds give none", { skip: !Database }, () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE plays (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, zone TEXT, track TEXT,
    artist TEXT, album TEXT, image_key TEXT, duration INTEGER, completed INTEGER DEFAULT 0);`);
  const store = createListeningStore({ db: () => db });
  store.migrate(db);
  const now = Date.now();
  for (let i = 0; i < 6; i++) {
    const id = store.startPlay({ ts: now - (10 - i) * 240000, zone: "Desk", track: "Song " + i, artist: "Coheed and Cambria",
      album: "Good Apollo", image_key: "", duration: 240, album_key: "good apollo|coheed", profile: "1" });
    store.endPlay(id, 240, i !== 3);   // one skipped
  }
  const who = { id: "1", legacy: true };
  const smart = () => chooseSeeds(scoreArtists({ now, hubs: new Set(), albumPlays: store.albumPlayRows(who),
    albums: [{ key: "good apollo|coheed", title: "Good Apollo", credits: [{ canon: "coheed and cambria", name: "Coheed and Cambria" }], genres: [], year: 2005 }],
    trackPlays: store.trackPlaysAlone(who).map(t => ({ key: t.key, ts: t.ts, artists: [{ canon: canon(t.artist), name: t.artist }] })) }), 24).seeds;
  assert.deepEqual(smart().filter(s => s.via !== "owned"), [], "the premise: Smart Picks' own has none");
  const seeds = createSeeds({ canon, library: () => new Set(["coheed and cambria"]), smart, never: () => new Set(),
    played: (p, since, limit) => playedArtists(store.playedArtistRows(since, who), { limit }) });
  assert.deepEqual(names(seeds("1")), ["Coheed and Cambria"]);
});

test("Smart Picks' come first, nobody twice, the merely owned, radio's own finds and Tune's Never left out, and no more than fit", () => {
  const seeds = createSeeds({ canon, never: () => new Set(["never"]), library: () => new Set(["album", "never", ...Array.from({ length: 40 }, (_, i) => "t" + i)]),
    smart: () => [{ name: "Album", via: "listening" }, { name: "Shelf", via: "owned" }, { name: "Asked", via: "more" }],
    played: () => [{ name: "ALBUM" }, { name: "Found By Radio" }, { name: "Never" }, ...Array.from({ length: 40 }, (_, i) => ({ name: "T" + i }))] });
  const got = names(seeds("1"));
  assert.deepEqual(got.slice(0, 3), ["Album", "Asked", "T0"]);
  assert.equal(got.length, MAX);
});
