// @ts-check
"use strict";
/*
 * radio-resume.js — Random Album Radio's own Play (moved out of index.js in 2.1.1-t84): an album it queued landed in a
 * queue Roon had already stopped, so it finishes what it started. It resumes the queue, never replaces it. Whether to is
 * lib/radio.js's radioResumeDecision, whose radioResumeMaxTries bounds the tries.
 *
 * Never called for a reconnect's snapshot: those are zones as they already were, and starting music on the strength of a
 * state nobody saw happen is what the caller's isInitial prevents.
 */
const { radioResumeDecision } = require("./radio");

/** @param {{ play: (zoneId: string, done: (err: any) => void) => void, recheck: (zoneId: string) => void }} d */
function createRadioResume(d) {
  return (/** @type {any} */ z, /** @type {any} */ st) => {
    if (!radioResumeDecision(z, true, st)) return false;
    const zid = z.zone_id;
    st.resumed = true;
    st.resumeTries++;
    console.log("[radio] resume -> " + zid + " (our append landed on a stopped zone, remaining=" +
                z.queue_items_remaining + ", try " + st.resumeTries + ")");
    const failed = (/** @type {string} */ why) => {
      console.error("[radio] resume failed -> " + zid + ": " + why);
      // A refusal that passes must not be the end of it: that leaves the silent zone with a full queue this exists to clear.
      st.resumed = false;
      d.recheck(zid);
    };
    try {
      d.play(zid, (err) => { if (err) failed(typeof err === "string" ? err : JSON.stringify(err)); });
    } catch (e) {
      failed(/** @type {Error} */ (e).message);
    }
    return true;
  };
}

module.exports = { createRadioResume };
