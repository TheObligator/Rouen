"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDiscovery } = require("../../lib/radio-discovery");
const { settings } = require("../../lib/radio-tuning");
const { createRadioMemory } = require("../../lib/radio-memory");

function fixture() {
  const events = [];
  const track = (id, title, artist) => ({ queue_item_id: id, image_key: title, three_line: { line3: title, line2: artist } });
  const queue = [track(1, "Record", "New"), track(2, "Record", "Guest"), track(3, "Next", "Known")];
  const opts = {
    blocks: () => [], save: keys => { events.push(keys); return true; },
    key: a => a.title + "/" + a.subtitle, zone: () => ({ now_playing: queue[0] }),
    queue: async () => queue, active: () => false, byImage: () => null,
    transport: () => ({ play_from_here: (_, id, done) => { events.push(id); done(); },
      control: (_, op, done) => { events.push(op); done(); } }),
    remove: async (_, ids) => { events.push(ids); return { ok: true }; },
    tune: () => settings({ discovery: 100 }), pool: () => [{ title: "Next", subtitle: "Known" }],
    profile: () => "me", ready: () => true, seeds: () => [{ name: "Known" }],
    mbid: async () => "seed", canon: n => n, library: () => new Set(["Known"]), excluded: () => new Set(),
    similar: async () => ["Known", "New"].map(name => ({ name, seed: "seed", mbid: name, score: 1 })),
    resolve: async artist => ({ title: "Record", artist, service: "tidal" }),
    memory: () => createRadioMemory({ load: () => null, save() {} }), recent: () => new Set(), listenKey: a => a.title,
  };
  const body = { zone: "z", title: "Record", artist: "New" };
  return { opts, body, events, queue };
}

test("discovery excludes owned artists and permanently excluded records even at 100%", async () => {
  const { opts, body, events } = fixture();
  const radio = createDiscovery(opts);
  assert.equal((await radio.pick("z")).subtitle, "New");
  await radio.act({ ...body, action: "remove" });
  assert.deepEqual(events, [["Record/New"], [2], 3]);
  opts.blocks = () => events[0];
  assert.equal((await createDiscovery(opts).pick("z")).title, "Next");
});

test("skip crosses a guest track and leaves the album eligible", async () => {
  const { opts, body, events } = fixture();
  const radio = createDiscovery(opts);
  await radio.act({ ...body, action: "skip" });
  assert.deepEqual(events, [3]);
  assert.equal((await radio.pick("z")).title, "Record");
});

test("stale requests and failed persistence cannot edit the queue", async () => {
  const { opts, body, events } = fixture();
  opts.save = () => false;
  const radio = createDiscovery(opts);
  await assert.rejects(radio.act({ ...body, action: "remove", artist: "Other" }), /changed/);
  await assert.rejects(radio.act({ ...body, action: "remove" }), /save/);
  assert.deepEqual(events, []);
});

test("last album stops when radio is off, and no listening history falls back to the library", async () => {
  const { opts, body, events, queue } = fixture();
  queue.pop();
  opts.seeds = () => [];
  const radio = createDiscovery(opts);
  await radio.act({ ...body, action: "skip" });
  assert.deepEqual(events, ["stop"]);
  assert.equal((await radio.pick("z")).title, "Next");
});
