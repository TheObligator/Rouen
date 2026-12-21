// @ts-check
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const DAY = 86400000;

/** One operator-readable diagnostic, behind the normal API login guard. No HTTP reader.
 * @param {any} app @param {string} dir */
function mountSharedLog(app, dir) {
  const file = path.join(dir, "latest.txt");
  const temp = path.join(dir, "pending.txt");
  let busy = false;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  function expire() {
    clearTimeout(timer);
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) return;
      const left = stat.mtimeMs + DAY - Date.now();
      if (left <= 0) fs.unlinkSync(file);
      else timer = setTimeout(expire, Math.ceil(Math.min(left, DAY))).unref();
    } catch {
      console.warn("[phone] Could not expire the shared log. Retrying in one minute.");
      timer = setTimeout(expire, 60000).unref();
    }
  }
  expire();
  try { fs.rmSync(temp, { force: true }); } catch { console.warn("[phone] Cannot clear partial log"); }
  app.post("/api/phone/shared-log", async (/** @type {any} */ req, /** @type {any} */ res) => {
    const report = req.body?.report;
    if (typeof report !== "string" || !report.trim() || report.includes("\0")) return res.sendStatus(400);
    if (Buffer.byteLength(report) > 256 * 1024) return res.sendStatus(413);
    if (busy) return res.sendStatus(409);
    busy = true;
    try {
      const receipt = randomBytes(4).toString("hex").toUpperCase();
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(temp, receipt + " " + new Date().toISOString() + "\n" + report, { flag: "wx", mode: 0o600 });
      await fs.promises.rename(temp, file);
      expire();
      res.json({ receipt });
    } catch {
      await fs.promises.rm(temp, { force: true }).catch(() => console.warn("[phone] Cannot clear partial log"));
      res.sendStatus(500);
    } finally { busy = false; }
  });
}

module.exports = { mountSharedLog };
