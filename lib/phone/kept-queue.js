// @ts-check
"use strict";
/*
 * kept-queue.js — whether a phone back in Roon has a queue (dev/design/queue-transfer.md §2.4, 2.1.1-t90).
 *
 * Roon announces a phone that rejoins as stopped with nothing queued, then loads the queue it kept and doesn't say so:
 * 248 of 257 rejoins in the owner's logs of December 2026. Nothing but a first report says it is empty, so that report
 * is not an answer. Rouen's own connection to the server usually shows the queue within a second; without it, a fresh
 * read of Roon's zones does. Roon moves such a queue whole (all 5 in those logs), so it need only be seen.
 */

const LOOK_MS = 250;
/** How long an empty phone is looked at before it is taken for empty. */
const LOOKS = 12;
/** The looks at which Roon is asked afresh: once it has usually loaded the queue, and before giving up. */
const FRESH_AT = new Set([4, LOOKS - 1]);

/** Something to move: a track in hand or tracks queued. @param {any} z */
const hasSome = (z) => !!z.now_playing || (typeof z.queue_items_remaining === "number" && z.queue_items_remaining > 0);

/** @param {{ phone: (deviceId: string) => any, refresh?: (zoneId: string) => Promise<void>, sleep?: (ms: number) => Promise<void> }} d */
function createKeptQueue(d) {
  const sleep = d.sleep || ((/** @type {number} */ ms) => new Promise((/** @type {(v: void) => void} */ r) => { setTimeout(r, ms); }));
  return {
    /** The phone's zone once it shows a queue or has had its time to; null when it has left Roon. @param {string} deviceId */
    async look(deviceId) {
      for (let i = 0; i < LOOKS; i++) {
        const z = d.phone(deviceId);
        if (!z || z.state === "playing" || z.state === "loading" || hasSome(z)) return z;
        if (FRESH_AT.has(i)) await d.refresh?.(z.zone_id);
        await sleep(LOOK_MS);
      }
      return d.phone(deviceId);
    },
  };
}

/**
 * One zone read afresh from the official API, and put in the map when it shows a queue the feed never told of.
 * Resolves whatever happens: unread, the zone stays as it was last said.
 * @param {() => any} transport @param {{ reread: (zone: any) => void }} live  lib/zone-live.js
 */
function refreshFrom(transport, live) {
  return (/** @type {string} */ zoneId) => new Promise((/** @type {(v: void) => void} */ resolve) => {
    const timer = setTimeout(resolve, 2000);
    const done = () => { clearTimeout(timer); resolve(); };
    try {
      const t = transport();
      if (!t) { done(); return; }
      t.get_zones((/** @type {any} */ err, /** @type {any} */ body) => {
        const z = err ? null : (body?.zones || []).find((/** @type {any} */ x) => x.zone_id === zoneId);
        if (z && hasSome(z)) live.reread(z);
        done();
      });
    } catch (e) {
      console.warn("[handover] Roon's zones could not be read afresh: " + /** @type {Error} */ (e).message);
      done();
    }
  });
}

module.exports = { createKeptQueue, refreshFrom, hasSome };
