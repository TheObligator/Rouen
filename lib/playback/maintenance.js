// @ts-check
"use strict";
const path = require("node:path");
const { listenPrivate } = require("./listen");

/** @param {number | null} idleMs @param {any} phones @param {any} status */
function maintenanceState(idleMs, phones, status) {
  const ready = idleMs !== null && Array.isArray(phones) && (status?.enabled === false ||
    (status?.enabled === true && status.online === true && status.serving === true));
  const idle = ready && idleMs >= 60000 && phones.every((/** @type {any} */ d) => {
    if (d?.online === false) return true;
    const p = d?.player;
    // Wait for Roon's stop after Pause, including any preloaded successor.
    return d?.online === true && p?.session === null && p.pending === null &&
      ["paused", "stopped", "ended"].includes(p.device?.state);
  });
  return { ready, idle };
}

/** Only the local updater needs this. Keep it off the public HTTP listener.
 * @param {string} dir @param {() => number | null} idleMs
 * @param {() => Promise<{ phones: any, status: any }>} readWorker */
function listenMaintenance(dir, idleMs, readWorker) {
  return listenPrivate(path.join(dir, "maintenance.sock"), async (/** @type {any} */ req, /** @type {any} */ res) => {
    if (req.method !== "GET" || req.url !== "/idle") return res.writeHead(404).end();
    try {
      const { phones, status } = await readWorker();
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(maintenanceState(idleMs(), phones, status)));
    } catch {
      res.writeHead(503).end();
    }
  });
}

module.exports = { maintenanceState, listenMaintenance };
