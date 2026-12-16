"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createTuning, choose, settings, DAY } = require("../../lib/radio-tuning");
const { createRadioMemory } = require("../../lib/radio-memory");

const pool = [["First", "A", "Jazz"], ["Second", "a", "Folk"], ["Third", "B", "Jazz"],
  ["Fourth", "C", "Jazz"]].map(([title, subtitle, tag]) => ({ title, subtitle, tag }));

function fixture() {
  let time = 500 * DAY;
  const memory = createRadioMemory({ now: () => time, windowMs: 365 * DAY, load: () => null, save() {} });
  const deps = { memory, genres: a => [a.tag], key: a => a.title, heard: () => false,
    similar: async () => [{ name: "C" }, { name: "A" }] };
  const pick = (options, rolls = [], albums = pool) =>
    choose(albums, pool[0], settings(options), deps, () => rolls.shift() ?? 0);
  return { deps, pick, tick: days => { time += days * DAY; } };
}

test("artist and album gaps expire independently, including off and an exhausted library", async () => {
  const { deps, pick, tick } = fixture();
  deps.memory.note("First");
  assert.equal(await pick({ artistDays: 7 }), pool[2]);
  assert.equal(await pick({ artistDays: 7 }, [], pool.slice(0, 2)), pool[1]);
  tick(7);
  assert.equal(await pick({ artistDays: 7 }), pool[1]);
  assert.equal(await pick({ albumDays: 0 }), pool[0]);
  tick(176);
  assert.equal(await pick({}), pool[0]);
  assert.equal(await pick({ albumDays: 365 }), pool[1]);
});

test("independent matching rolls prefer both, then either, and respect recent listening", async () => {
  const { deps, pick } = fixture();
  deps.memory.note("First");
  const opts = { fans: 50, genre: 50 };
  assert.equal(await pick(opts, [.49, .49]), pool[3]);
  assert.equal(await pick(opts, [.5, .49]), pool[2]);
  assert.equal(await pick(opts, [.49, .5]), pool[1]);
  deps.heard = a => a === pool[3];
  assert.equal(await pick(opts), pool[1]);
  assert.equal(await pick({ ...opts, heardDays: 0 }), pool[3]);
  deps.similar = async () => { throw new Error("offline"); };
  assert.equal(await pick(opts), pool[2]);
  deps.genres = () => [];
  assert.equal(await pick(opts), pool[1]);
});

test("Roon previews, commits and Rouen edits use the same validated settings", () => {
  const store = {}, layout = { values: {} };
  const mix = createTuning(() => store, p => Object.assign(store, p));
  mix.addLayout([], layout.values, { z: { zone_id: "z" } }, new Set(["z"]));
  assert.equal(layout.values.radio_z, "yes");
  assert.equal(layout.values.mix_albumDays, "183");
  assert.ok(mix.applyRoon({ mix_fans: "65" }, layout, true));
  assert.equal(mix.read().fans, 0);
  assert.ok(mix.applyRoon({ mix_fans: "65" }, layout, false));
  assert.equal(mix.read().fans, 65);
  assert.equal(mix.applyRoon({ mix_genre: "201" }, layout, false), false);
  let post, refreshed = 0;
  mix.routes({ get() {}, post: (_, fn) => { post = fn; } }, () => refreshed++);
  const res = { status(code) { this.code = code; return this; }, json() {} };
  post({ body: { fans: -1 } }, res);
  assert.equal(res.code, 400);
  post({ body: settings({ genre: 95 }) }, res);
  mix.addLayout([], layout.values, {}, new Set());
  assert.equal(layout.values.mix_genre, "95");
  assert.equal(refreshed, 1);
});

test("both controls wait for Roon and only start a zone that released its own radio", () => {
  const { setZone } = require("../../lib/radio-tuning");
  let roon = true, reply, answer, starts = 0;
  const active = new Set();
  const ops = {
    active, release: (_, cb) => { reply = cb; }, forget() {}, persist() {},
    report: id => ({ own: active.has(id), roon }), start: () => starts++
  };
  const done = result => { answer = result; };
  setZone("z", true, done, ops);
  assert.equal(answer, undefined);
  reply();
  assert.deepEqual(answer, { own: false, roon: true });
  assert.equal(starts, 0);
  setZone("z", true, done, ops);
  roon = false;
  reply();
  assert.deepEqual(answer, { own: true, roon: false });
  assert.equal(starts, 1);
  setZone("z", false, done, ops);
  assert.deepEqual(answer, { own: false, roon: false });
  assert.equal(starts, 1);
});

test("album and artist each unlock on the first of elapsed time or intervening adds", async () => {
  const { deps, pick, tick } = fixture();
  const mix = { albumDays: 30, albumCount: 3, artistDays: 7, artistCount: 2 };
  deps.memory.note("First");
  deps.memory.note("Third");
  assert.equal(await pick(mix), pool[3]);
  deps.memory.note("Fourth");
  assert.equal(await pick(mix), pool[1]);
  deps.memory.note("Third");
  assert.equal(await pick(mix), pool[0]);
  deps.memory.note("First");
  tick(7);
  assert.equal(await pick(mix), pool[1]);
  tick(23);
  assert.equal(await pick(mix), pool[0]);
});

test("count-only gaps retain repeated adds through restart and timestamp expiry", async () => {
  let data = null, time = 500 * DAY;
  const open = () => createRadioMemory({ load: () => data, now: () => time,
    save: (played, recent) => { data = { played, recent }; } });
  const memory = open();
  for (const key of ["First", "Third", "Third"]) memory.note(key);
  time += 400 * DAY;
  const deps = { memory: open(), key: a => a.title };
  const pick = opts => choose(pool, null, settings({ albumDays: 0, ...opts }), deps, () => 0);
  assert.equal(await pick({ albumCount: 3 }), pool[1]);
  assert.equal(await pick({ albumCount: 2 }), pool[0]);
  assert.equal(await pick({ artistCount: 3 }), pool[3]);
  assert.equal(await pick({ artistCount: 2 }), pool[0]);
});

test("Roon edits both counts independently and existing settings default to off", () => {
  const store = { radioMix: { albumDays: 90 } };
  const mix = createTuning(() => store, p => Object.assign(store, p));
  const layout = { values: {} };
  mix.addLayout([], layout.values, {}, new Set());
  assert.equal(layout.values.mix_albumCount, "0");
  assert.equal(layout.values.mix_artistCount, "0");
  assert.ok(mix.applyRoon({ mix_albumCount: "100", mix_artistCount: "7" }, layout, false));
  assert.deepEqual(mix.read(), settings({ albumDays: 90, albumCount: 100, artistCount: 7 }));
});
