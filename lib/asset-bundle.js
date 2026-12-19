// @ts-check
"use strict";
/*
 * asset-bundle.js — Zero-build-step runtime asset bundling for index.html.
 *
 * Eliminates the 73-request HTTP/1.1 no-cache waterfall on cold opens and cellular/Tailscale loads by
 * concatenating index.html's ordered CSS and JS files once in memory at server startup under content-hashed,
 * immutable URLs (/bundle-<hash>.css, /bundle-mid-<hash>.js, /bundle-app-<hash>.js).
 *
 * - public/index.html on disk stays untouched for file:// DOM tests and Android PageStore.
 * - Bundle URLs live at root "/" so relative `new URL("foo.js", document.currentScript.src)` resolves identically.
 * - Individual files remain served by express.static as fallback.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

/**
 * @param {string} publicDir
 * @param {string[]} relPaths
 * @param {string} sep
 * @returns {{ body: Buffer, gzip: Buffer, hash: string }}
 */
function buildBundle(publicDir, relPaths, sep) {
  const parts = [];
  for (const rel of relPaths) {
    const clean = rel.replace(/^\/+/, "");
    const full = path.join(publicDir, ...clean.split("/"));
    parts.push(fs.readFileSync(full));
    parts.push(Buffer.from(sep, "utf8"));
  }
  const body = Buffer.concat(parts);
  const hash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 12);
  const gzip = zlib.gzipSync(body, { level: 6 });
  return { body, gzip, hash };
}

/**
 * Rewrite consecutive local stylesheet/script tags in `html` into single hashed bundle tags.
 * @param {string} publicDir
 */
function prepareAssetBundles(publicDir) {
  const htmlPath = path.join(publicDir, "index.html");
  const rawHtml = fs.readFileSync(htmlPath, "utf8");
  /** @type {Map<string, { type: string, body: Buffer, gzip: Buffer }>} */
  const assets = new Map();

  // 1. Head stylesheets (<link rel="stylesheet" href="/...css">).
  /** @type {string[]} */
  const cssFiles = [];
  let html = rawHtml.replace(
    /(?:[ \t]*<link\s+rel="stylesheet"\s+href="(\/[^"]+\.css)">\s*)+/g,
    (block) => {
      const found = [...block.matchAll(/href="(\/[^"]+\.css)"/g)].map((m) => m[1]);
      if (found.length < 2) return block;
      cssFiles.push(...found);
      const b = buildBundle(publicDir, found, "\n");
      const url = `/bundle-${b.hash}.css`;
      assets.set(url, { type: "text/css; charset=utf-8", body: b.body, gzip: b.gzip });
      return `  <link rel="stylesheet" href="${url}">\n`;
    }
  );

  // 2. Contiguous local <script src="/...js"></script> runs (separated only by whitespace/HTML comments).
  // Use a strict single-comment pattern that cannot cross `-->` during regex backtracking.
  let idx = 0;
  html = html.replace(
    /(?:[ \t]*(?:<!--(?:(?!-->)[\s\S])*-->\s*)*<script\s+src="(\/[^"]+\.js)"><\/script>\s*)+/g,
    (block) => {
      const found = [...block.matchAll(/<script\s+src="(\/[^"]+\.js)"><\/script>/g)].map((m) => m[1]);
      if (found.length < 2) return block;
      const b = buildBundle(publicDir, found, "\n;\n");
      const tag = idx++ === 0 ? "mid" : "app";
      const url = `/bundle-${tag}-${b.hash}.js`;
      assets.set(url, { type: "application/javascript; charset=utf-8", body: b.body, gzip: b.gzip });
      return `  <script src="${url}"></script>\n`;
    }
  );

  const htmlBuf = Buffer.from(html, "utf8");
  const htmlEtag = `"${crypto.createHash("sha256").update(htmlBuf).digest("hex").slice(0, 24)}"`;
  return { htmlBuf, htmlEtag, assets, cssCount: cssFiles.length };
}

/**
 * Mount bundled index.html and immutable bundle assets ahead of express.static.
 * @param {any} app
 * @param {{ publicDir: string }} deps
 */
function mountAssetBundle(app, deps) {
  let prepared;
  try {
    prepared = prepareAssetBundles(deps.publicDir);
  } catch (e) {
    console.warn("[assets] bundle preparation skipped:", /** @type {Error} */ (e).message);
    return null;
  }

  app.use((/** @type {any} */ req, /** @type {any} */ res, /** @type {Function} */ next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    const p = req.path;
    if (p === "/" || p === "/index.html") {
      res.set("Cache-Control", "no-cache");
      res.set("ETag", prepared.htmlEtag);
      if (String(req.headers["if-none-match"] || "") === prepared.htmlEtag) return res.status(304).end();
      res.type("text/html; charset=utf-8");
      return req.method === "HEAD" ? res.end() : res.send(prepared.htmlBuf);
    }
    const asset = prepared.assets.get(p);
    if (!asset) return next();
    res.set("Content-Type", asset.type);
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Vary", "Accept-Encoding");
    if (/\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""))) {
      res.set("Content-Encoding", "gzip");
      return req.method === "HEAD" ? res.end() : res.send(asset.gzip);
    }
    return req.method === "HEAD" ? res.end() : res.send(asset.body);
  });
  return prepared;
}

module.exports = { mountAssetBundle, prepareAssetBundles };
