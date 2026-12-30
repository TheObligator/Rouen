// @ts-check
"use strict";

// The extension feed has no "transferred" event. Keep each zone as it last was: the SDK moves the position in the
// object kept here, but the server's own zones are a new object at every push, which moved() brings (2.1.1-t82).
function track(z) {
  const np = z?.now_playing;
  const lines = np?.three_line || np?.two_line;
  if (!lines?.line1 || !(lines.line2 || lines.line3)) return null;
  return JSON.stringify([lines.line1, lines.line2, lines.line3]);
}

function matches(a, b) {
  if (!track(a) || track(a) !== track(b)) return false;
  const x = a.now_playing, y = b.now_playing;
  if (x.length && y.length && Math.abs(x.length - y.length) > 1) return false;
  const count = Number.isFinite(a.queue_items_remaining) && Number.isFinite(b.queue_items_remaining);
  if (count && a.queue_items_remaining !== b.queue_items_remaining) return false;
  const seek = Number.isFinite(x.seek_position) && Number.isFinite(y.seek_position);
  if (seek && Math.abs(x.seek_position - y.seek_position) > 5) return false;
  // Starting a single track from the beginning is weak evidence on its own.
  return (seek && x.seek_position > 5) || (count && a.queue_items_remaining > 1);
}

function createDesktopRadio(d) {
  const previous = new Map(), departures = new Map(), arrivals = new Map();
  const later = d.later || setTimeout, cancel = d.cancel || clearTimeout;
  const windowMs = 3000;
  let settle;
  function drop(map, id) {
    if (map.has(id)) cancel(map.get(id).timer);
    map.delete(id);
  }
  function clear(id) {
    drop(departures, id);
    drop(arrivals, id);
    previous.delete(id);
  }
  function reset() {
    cancel(settle);
    settle = undefined;
    for (const id of previous.keys()) clear(id);
  }
  function remember(map, id, zone) {
    drop(map, id);
    const entry = { zone, timer: undefined, held: false };
    entry.timer = later(() => {
      map.delete(id);
      // An unmatched stop goes back through the existing end-of-queue logic.
      if ((map === departures || entry.held) && d.enabled.has(id)) d.resume(id);
    }, windowMs);
    map.set(id, entry);
  }
  function reconcile() {
    settle = undefined;
    for (const [from, src] of departures) {
      if (!d.enabled.has(from) || d.pending(from)) continue;
      const candidates = [...arrivals].filter(([to, dst]) =>
        to !== from && !d.pending(to) && matches(src.zone, dst.zone));
      if (candidates.length !== 1) continue;
      const [to, dst] = candidates[0];
      if ([...departures.values()].filter(other => matches(other.zone, dst.zone)).length !== 1) continue;
      drop(departures, from);
      drop(arrivals, to);
      d.follow(from, to);
    }
  }
  function observe(z, initial = false) {
    const id = z.zone_id, old = previous.get(id);
    previous.set(id, z);
    if (initial || d.pending(id)) {
      drop(departures, id);
      drop(arrivals, id);
      return;
    }
    if (z.state === "stopped" && (z.queue_items_remaining === 0 ||
        (!z.now_playing && z.queue_items_remaining == null))) {
      drop(arrivals, id);
      if (old && old.state !== "stopped" && track(old) && d.enabled.has(id)) {
        remember(departures, id, old);
      }
    } else {
      drop(departures, id);
      if (!track(z) || !["playing","loading","paused"].includes(z.state)) {
        drop(arrivals, id);
      } else if (old && (old.state === "stopped" || track(old) !== track(z))) {
        remember(arrivals, id, z);
      } else if (arrivals.has(id)) {
        arrivals.get(id).zone = z;
      }
    }
    // Collect the whole feed batch before deciding, regardless of zone order.
    const arrival = arrivals.get(id);
    if (arrival && d.enabled.has(id)) {
      // When both radios are on, do not append to the incoming queue twice.
      arrival.held = [...previous.keys()].some(other => other !== id && d.enabled.has(other) &&
        matches(departures.get(other)?.zone || previous.get(other), z));
    }
    if (departures.size && arrivals.size && !settle) {
      settle = later(reconcile, 120);
    }
  }
  /** Its position alone moved. @param {any} z */
  function moved(z) {
    if (previous.has(z.zone_id)) previous.set(z.zone_id, z);
    const arrival = arrivals.get(z.zone_id);
    if (arrival) arrival.zone = z;
  }
  return { observe, moved, clear, reset, waiting: id => departures.has(id) || !!arrivals.get(id)?.held };
}
module.exports = { createDesktopRadio };
