// @ts-check
"use strict";

// Both the zone picker and phone handover move queues. Neither zone's radio switch is changed by it
// (dev/design/queue-transfer.md §3): until 2.1.1-t86 the switch went with the queue, and the zone left behind stayed off.
// A source stopping during or after a transfer is not an empty queue asking us to start another album.
/**
 * @param {{ enabled: { has: (id: string) => boolean }, wanted: (id: string) => boolean,
 *   move: (from: string, to: string, done: (err: any) => void) => void,
 *   releaseRoonRadio: (id: string, done: () => void) => void, ready: (id: string) => boolean,
 *   reset: (id: string) => void, left: (id: string) => void, refresh: (id: string) => void }} d
 *   enabled: the radio runs there now; wanted: it is switched on there, though Roon Radio may have the zone;
 *   left: the zone's queue has gone, so its stop starts nothing (radio-gate.js)
 */
function createRadioTransfer(d) {
  /** @type {Set<string>} */
  const busy = new Set();
  /** The last move, so the feed showing it a moment later is not taken for another. */
  let last = { from: "", to: "", at: 0 };

  /** @param {string} from @param {string} to @param {(err: any) => void} done @param {boolean} [observed] */
  function transfer(from, to, done, observed = false) {
    if (from === to) return done(null);
    if (busy.has(from) || busy.has(to)) return done("Zone transfer already in progress");
    const follow = d.enabled.has(from) && d.wanted(to);
    busy.add(from);
    busy.add(to);
    let settled = false, accepted = false;
    /** @type {any} */
    let timer;
    /** @param {any} error */
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      busy.delete(from);
      busy.delete(to);
      if (accepted) {
        d.reset(from);
        d.reset(to);
        d.left(from);
        last = { from, to, at: Date.now() };
      }
      // Re-evaluate as an initial observation. Never press play on a paused
      // handover or replace a queue on the strength of a transfer.
      for (const id of [from, to]) {
        if (d.enabled.has(id)) d.refresh(id);
      }
      done(error);
    }
    timer = setTimeout(() => finish(accepted ? null : "Zone transfer timed out"), 30000);
    try {
      /** @param {any} err */
      const acceptedMove = (err) => {
        if (settled || accepted) return;
        if (err) return finish(err);
        accepted = true;
        if (!follow) return finish(null);
        // The queue has moved even if Roon declines the settings change: Roon Radio then keeps the zone.
        d.releaseRoonRadio(to, () => {
          if (settled) return;
          if (!d.ready(to)) console.warn("[radio] queue moved but album radio could not follow");
          finish(null);
        });
      };
      if (observed) acceptedMove(null);
      else d.move(from, to, acceptedMove);
    } catch (err) {
      if (settled) throw err;
      finish(accepted ? null : /** @type {Error} */ (err).message);
    }
  }

  /** @param {string} from @param {string} to */
  function follow(from, to) {
    if (last.from === from && last.to === to && Date.now() - last.at < 10000) return;
    // Roon has already moved the queue. Never send a second transfer.
    transfer(from, to, (err) => {
      if (!err) console.log("[radio] followed external queue transfer");
    }, true);
  }
  return { transfer, follow, pending: (/** @type {string} */ id) => busy.has(id) };
}

module.exports = { createRadioTransfer };
