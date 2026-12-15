"use strict";

// Both the zone picker and phone handover move queues. A source stopping during
// transfer is not an empty queue asking us to start another album.
function createRadioTransfer(d) {
  const busy = new Set();

  function transfer(from, to, done) {
    if (from === to) return done(null);
    if (busy.has(from) || busy.has(to)) return done("Zone transfer already in progress");
    const follow = d.enabled.has(from);
    busy.add(from);
    busy.add(to);
    let settled = false;
    function finish(error, moved = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      busy.delete(from);
      busy.delete(to);
      if (moved) {
        d.enabled.delete(from);
        d.reset(from);
        d.reset(to);
        d.enabled.add(to);
        d.persist();
      }
      // Re-evaluate as an initial observation. Never press play on a paused
      // handover or replace a queue on the strength of a transfer.
      for (const id of [from, to]) {
        if (d.enabled.has(id)) d.refresh(id);
      }
      done(error);
    }
    let accepted = false;
    const timer = setTimeout(() => finish(accepted ? null : "Zone transfer timed out"), 30000);
    try {
      d.move(from, to, (err) => {
        if (settled || accepted) return;
        if (err) return finish(err);
        accepted = true;
        if (!follow || !d.enabled.has(from)) return finish(null);
        // The queue has moved even if Roon declines the settings change.
        // Keep the original radio setting in that case, without starting it.
        d.releaseRoonRadio(to, () => {
          if (settled) return;
          const canFollow = d.enabled.has(from) && d.ready(to);
          if (!canFollow) console.warn("[radio] queue moved but album radio could not follow");
          finish(null, canFollow);
        });
      });
    } catch (err) {
      if (settled) throw err;
      finish(accepted ? null : err.message);
    }
  }

  return { transfer, pending: (id) => busy.has(id) };
}

module.exports = { createRadioTransfer };
