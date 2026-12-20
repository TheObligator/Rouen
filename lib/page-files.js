// @ts-check
"use strict";
/*
 * page-files.js — Rouen's page files as Rouen for Android keeps them (dev/design/phone-page.md §3.1, 2.0.9-t24).
 *
 * The app keeps a copy of the page's files (public/) on the phone, one folder per Rouen version, and serves the page
 * from it. GET /api/page/files tells it what this Rouen's are: the version, and every file with its size and SHA-256,
 * so a new version costs only the files that changed. The version is Rouen's plus a mark of the files ("2.0.9+…"),
 * so files changed under the same package.json version (a test build) are new to the phone too. Worked out once, as
 * the server starts: public/ is the image's and does not change under a running server. An ETag makes asking again
 * one short answer.
 *
 * `pages` names the files express.static and index.js serve at a path of their own ("/" is static's index, "/display"
 * a route): the app serves those from its copy too. "/shelf" is left to Rouen, which sends it to "/" when the Shelf
 * is switched off (lib/shelf-routes.js).
 *
 * Behind the login like every /api route (lib/login-routes.js): the app asks with the WebView's own login (Api.kt).
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

/** @typedef {{ path: string, bytes: number, sha256: string }} PageFile */
/** @typedef {{ version: string, files: PageFile[], pages: Record<string, string>, etag: string }} PageListing */

/** The page's own paths, and the file each is. */
const PAGES = Object.freeze({ "/": "index.html", "/display": "display.html" });

/**
 * Every file under [dir], as served (forward slashes, no leading slash), in a fixed order. Dotfiles are left out, as
 * express.static leaves them out.
 * @param {string} dir
 * @returns {string[]}
 */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} at @param {string} rel */
  const visit = (at, rel) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) visit(path.join(at, e.name), r);
      else if (e.isFile()) out.push(r);
    }
  };
  visit(dir, "");
  return out.sort();
}

/**
 * The listing of [publicDir] for Rouen [version].
 * @param {string} publicDir
 * @param {string} version
 * @returns {PageListing}
 */
function listPageFiles(publicDir, version) {
  const files = walk(publicDir).map((p) => {
    const body = fs.readFileSync(path.join(publicDir, ...p.split("/")));
    return { path: p, bytes: body.length, sha256: crypto.createHash("sha256").update(body).digest("hex") };
  });
  const pages = Object.fromEntries(Object.entries(PAGES).filter(([, f]) => files.some((x) => x.path === f)));
  const sum = crypto.createHash("sha256").update(JSON.stringify({ version, files, pages })).digest("hex");
  // The app keeps one folder per version and fetches nothing for a version it has, so the files' own mark goes in
  // the version: a test build that changes public/ under the same package.json version is still new to the phone.
  return { version: `${version}+${sum.slice(0, 12)}`, files, pages, etag: `"${sum.slice(0, 32)}"` };
}

/**
 * GET /api/page/files.
 * @param {{ get: Function }} app
 * @param {{ publicDir: string, version: string }} deps
 * @returns {PageListing}
 */
function mountPageFiles(app, deps) {
  const listing = listPageFiles(deps.publicDir, deps.version);
  const body = JSON.stringify({ version: listing.version, files: listing.files, pages: listing.pages, pack: process.env.ROUEN_PAGE_PACK === "0" ? 0 : 1 });
  app.get("/api/page/files", (/** @type {any} */ req, /** @type {any} */ res) => {
    if (req.query?.pack !== undefined) return sendPack(req.query, res, listing, deps.publicDir);
    res.set("Cache-Control", "no-cache");
    res.set("ETag", listing.etag);
    if (String(req.headers["if-none-match"] || "") === listing.etag) return res.status(304).end();
    res.type("application/json").send(body);
  });
  return listing;
}

/** A bounded batch of just the missing assets, in manifest order. Names
 * come only from the startup listing. Android verifies every slice separately.
 * @param {any} query @param {any} res @param {PageListing} listing @param {string} dir */
async function sendPack(query, res, listing, dir) {
  if (query.version !== listing.version) return res.status(409).end();
  if (typeof query.pack !== "string" || !/^\d{1,5}(,\d{1,5}){0,31}$/.test(query.pack)) return res.status(400).end();
  const ids = query.pack.split(",").map(Number);
  const selected = [];
  let length = 0, prior = -1;
  for (const i of ids) {
    const file = listing.files[i];
    if (i <= prior || !file || (length += file.bytes) > 2 * 1024 * 1024) return res.status(400).end();
    selected.push(file);
    prior = i;
  }
  try {
    const data = await Promise.all(selected.map(f => fs.promises.readFile(path.join(dir, f.path))));
    res.set("Cache-Control", "private, no-store");
    return res.type("application/octet-stream").send(Buffer.concat(data));
  } catch {
    return res.status(503).end(); // The individual files remain a fallback.
  }
}

module.exports = { mountPageFiles, listPageFiles, PAGES };
