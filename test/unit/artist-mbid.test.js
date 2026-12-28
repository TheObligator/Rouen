"use strict";
// An artist's MusicBrainz id (lib/artist-mbid.js, 2.1.1-t81). A busy MusicBrainz (503) was remembered as "no such
// artist" until a restart, which left Random Album Radio's discovery with no artist to start from.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createArtistMbid } = require("../../lib/artist-mbid");

function fixture(answers, disk = new Map()) {
  const asked = [];
  const normalize = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const mbid = createArtistMbid({
    http: async url => { asked.push(url); const a = answers.shift(); if (a instanceof Error) throw a; return a; },
    wait: async () => {}, userAgent: "test", normalize, quote: s => s, sameName: (a, b) => normalize(a) !== "" && normalize(a) === normalize(b),
    get: k => disk.get(k) ?? null, put: (k, v) => disk.set(k, v),
  });
  return { mbid, asked, disk };
}
const answer = (...artists) => ({ artists: artists.map(([name, id]) => ({ name, id })) });

test("a busy MusicBrainz is asked again, not remembered as no such artist", async () => {
  const { mbid, asked } = fixture([new Error("HTTP 503"), answer(["Slint", "s1"])]);
  assert.equal(await mbid.find("Slint"), null);
  assert.equal(mbid.cached("Slint"), undefined);
  assert.equal(await mbid.find("Slint"), "s1");
  assert.equal(await mbid.find("Slint"), "s1");
  assert.equal(asked.length, 2);
});

test("no artist of that name is an answer, kept until a restart and no longer", async () => {
  const { mbid, asked, disk } = fixture([answer(["Lowe", "x"])]);
  assert.equal(await mbid.find("Low"), null);
  assert.equal(await mbid.find("Low"), null);
  assert.equal(mbid.cached("Low"), null);
  assert.equal(asked.length, 1);
  assert.equal(disk.size, 0);
});

test("an id found is known after a restart without asking", async () => {
  const { mbid, disk } = fixture([answer(["Slint", "s1"])]);
  await mbid.find("Slint");
  const again = fixture([], disk);
  assert.equal(again.mbid.cached("Slint"), "s1");
  assert.equal(await again.mbid.find("slint"), "s1");
  assert.equal(again.asked.length, 0);
});

test("two artists in a script normalize() strips keep their own ids", async () => {
  const { mbid } = fixture([answer(["坂本龍一", "a"]), answer(["久石譲", "b"])]);
  assert.equal(await mbid.find("坂本龍一"), "a");
  assert.equal(await mbid.find("久石譲"), "b");
});

test("asks at the same moment share one request", async () => {
  const { mbid, asked } = fixture([answer(["Slint", "s1"])]);
  assert.deepEqual(await Promise.all([mbid.find("Slint"), mbid.find("Slint")]), ["s1", "s1"]);
  assert.equal(asked.length, 1);
});

test("the wall display's photos: a busy site is asked again, an answer is kept", async () => {
  const { loadIndexFunctions } = require("../lib/extract");
  const { mayPass } = require("../../lib/lookup-once");
  const cache = new Map(), state = { id: null, known: undefined, http: null };
  let asked = 0;
  const F = loadIndexFunctions(["fetchArtistPhotos"], {
    DEBUG: false, fanartKey: "k", normalize: s => s.toLowerCase(), artistPhotoCache: cache, mayPass,
    fetchArtistMbid: async () => state.id, artistMbid: { cached: () => state.known },
    httpJson: async () => { asked++; if (state.http instanceof Error) throw state.http; return state.http; },
  });
  assert.deepEqual(await F.fetchArtistPhotos("Slint"), []);
  assert.equal(cache.size, 0, "MusicBrainz busy");
  state.id = state.known = "s1"; state.http = new Error("HTTP 503");
  assert.deepEqual(await F.fetchArtistPhotos("Slint"), []);
  assert.equal(cache.size, 0, "fanart.tv busy");
  state.http = { artistbackground: [{ url: "u" }] };
  assert.deepEqual(await F.fetchArtistPhotos("Slint"), ["u"]);
  assert.deepEqual(await F.fetchArtistPhotos("Slint"), ["u"]);
  assert.equal(asked, 2);
  state.http = new Error("HTTP 404");
  await F.fetchArtistPhotos("Low");
  assert.deepEqual(cache.get("low"), [], "none there is an answer");
});

test("an artist's tags are asked for by id, and a failure is thrown to the screen", async () => {
  const { mbid, asked } = fixture([{ id: "s1", tags: [] }, new Error("HTTP 503")]);
  assert.deepEqual(await mbid.tags("s1"), { id: "s1", tags: [] });
  assert.match(asked[0], /\/artist\/s1\?inc=tags&fmt=json$/);
  await assert.rejects(() => mbid.tags("s1"), /503/);
});
