"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDesktopRadio } = require("../../lib/radio-desktop");
const { createRadioTransfer } = require("../../lib/radio-transfer");
const { createZoneLive } = require("../../lib/zone-live");

const empty = zone_id => ({ zone_id, state: "stopped", queue_items_remaining: 0 });
function playing(zone_id, seek = 70, count = 7, title = "Track") {
  return { zone_id, state: "playing", queue_items_remaining: count,
    now_playing: { three_line: { line1: title, line2: "Artist", line3: "Album" },
      length: 240, seek_position: seek } };
}

function rig(ids = ["pc","phone","office"], start = playing("pc")) {
  const enabled = new Set(ids), followed = [], resumed = [], moved = [], timers = new Set();
  const transfer = createRadioTransfer({
    enabled, wanted: () => true, move: (...args) => moved.push(args), ready: () => true,
    releaseRoonRadio: (_, done) => done(), reset() {}, refresh() {},
    left: id => followed.push(id),
  });
  const desktop = createDesktopRadio({
    enabled, pending: transfer.pending, follow: transfer.follow, resume: id => resumed.push(id),
    later: (fn, ms) => { const t = { fn, ms }; timers.add(t); return t; },
    cancel: t => timers.delete(t),
  });
  const live = createZoneLive({ hooks: {
    added: z => desktop.observe(z, true), changed: z => desktop.observe(z), ticked: z => desktop.moved(z),
    removed: desktop.clear, reset: desktop.reset,
  } });
  live.official("Subscribed", {zones:[start, empty("phone"), empty("office")]});
  return { enabled, followed, resumed, moved, desktop, live, transfer,
    push: (...zones_changed) => live.official("Changed", { zones_changed }),
    flush: (ms = 120) => {
      for (const t of [...timers].sort((a,b) => a.ms - b.ms)) {
        if (t.ms <= ms && timers.delete(t)) t.fn();
      }
    },
  };
}

test("desktop moves are followed in either push order and back, without transferring the queue again", () => {
  for (const first of [true,false]) {
    const w = rig();
    const events = [empty("pc"),playing("phone",72)];
    for (const z of first ? events : events.reverse()) w.push(z);
    assert.equal(w.desktop.waiting("pc"),true);
    w.flush();
    assert.deepEqual(w.followed,["pc"]);
    w.push(playing("pc",74),empty("phone"));
    w.flush(3000);
    assert.deepEqual(w.followed,["pc","phone"]);
    assert.deepEqual(w.resumed,[]);
    assert.deepEqual(w.moved,[]);
  }
});

test("paused transfers and destinations with radio on too do not append twice", () => {
  const w = rig(undefined, {...playing("pc"),state:"paused"});
  w.push({...playing("phone"),state:"paused"},empty("pc"));
  assert.equal(w.desktop.waiting("phone"),true);
  w.flush(3000);
  assert.deepEqual(w.followed,["pc"]);
  assert.deepEqual(w.resumed,[]);
});

test("an ordinary queue end resumes normal radio handling exactly once", () => {
  const w = rig();
  w.push(empty("pc"));
  w.flush();
  assert.deepEqual(w.resumed,[]);
  w.flush(3000);
  assert.deepEqual(w.resumed,["pc"]);
  w.push(playing("phone"));
  w.flush();
  assert.deepEqual(w.followed,[]);
});

test("different songs, queue lengths, positions or multiple receivers are not a transfer", () => {
  for (const dest of [[playing("phone",70,7,"Other")], [playing("phone",70,4)],
    [playing("phone",0)], [playing("phone"),playing("office")]]) {
    const w = rig();
    w.push(empty("pc"),...dest);
    w.flush(3000);
    assert.deepEqual(w.followed,[]);
    // The zones that only looked like receivers are looked at again too: their radio was held meanwhile.
    assert.deepEqual(w.resumed.filter(id => id === "pc"),["pc"]);
  }
});

test("single-track restarts with no distinct position are not transfers", () => {
  const w = rig(undefined,playing("pc",0,1));
  w.push(empty("pc"),playing("phone",0,1));
  w.flush(3000);
  assert.deepEqual(w.followed,[]);
});

test("reconnection, zone removal, resumed source or disabled radio cancel a pending match", () => {
  for (const cancel of [w => w.live.official("Subscribed",{zones:[playing("phone")]}),
    w => w.live.official("Changed",{zones_removed:["pc"]}),
    w => w.push(playing("pc")), w => w.enabled.clear()]) {
    const w = rig();
    w.push(empty("pc"),playing("phone"));
    cancel(w);
    w.flush(3000);
    assert.deepEqual(w.followed,[]);
    // Looking again at a zone that is playing is harmless; a stopped one would start an album.
    assert.ok(w.resumed.every(id => w.live.map[id].state !== "stopped"));
  }
});

test("Rouen-initiated moves are handled only once", () => {
  const w = rig();
  w.transfer.transfer("pc","phone",assert.ifError);
  w.push(empty("pc"),playing("phone"));
  w.moved[0][2](null);
  w.flush(3000);
  assert.deepEqual(w.followed,["pc"]);
  assert.deepEqual(w.resumed,[]);
});

test("a song well under way is followed when each position comes in a zone object of its own (2.1.1-t82)", () => {
  // The server's own zones are read anew at every push (lib/zone-live.js), not moved in place as the SDK's are.
  const w = rig(undefined, playing("pc", 10));
  w.desktop.moved(playing("pc", 90));
  w.push(empty("pc"), playing("phone", 91));
  w.flush();
  assert.deepEqual(w.followed, ["pc"]);
});
