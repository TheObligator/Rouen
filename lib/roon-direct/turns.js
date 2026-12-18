// @ts-check
"use strict";
// The Core graph has one reader at a time. Never interrupt the active turn.
// Bound priority bursts so a busy controller cannot starve library reads.
/** @returns {<T>(fn: () => Promise<T>, priority?: boolean) => Promise<T>} */
function createTurns() {
  /** @type {Array<() => void>} */
  const controls = [];
  /** @type {Array<() => void>} */
  const reads = [];
  let active = false, burst = 0;
  function next() {
    const priority = controls.length && (!reads.length || burst < 8);
    const run = (priority ? controls : reads).shift();
    burst = priority ? burst + 1 : 0;
    if (run) run();
    else active = false;
  }
  return (fn, priority = false) => new Promise((resolve, reject) => {
    function run() {
      active = true;
      try { Promise.resolve(fn()).then(resolve, reject).then(next); }
      catch (e) { reject(e); next(); }
    }
    if (!active) run();
    else (priority ? controls : reads).push(require("node:async_hooks").AsyncResource.bind(run));
  });
}

module.exports = { createTurns };
