// @ts-check
"use strict";

// The public listener and Tailscale stay with the player. Every new request,
// including an audio GET, passes the current app's login guard when available.
const http = require("node:http");

const { savedSession } = require("../login");
const { resolve } = require("node:path");

const hop = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
  "trailer", "transfer-encoding", "upgrade", "x-rouen-stream"];

/** @param {http.IncomingHttpHeaders} raw */
function headers(raw) {
  const clean = { ...raw };
  for (const key of [...hop, ...(raw.connection || "").split(",")]) delete clean[key.trim().toLowerCase()];
  return clean;
}

/** @param {string} socketPath @param {(req: http.IncomingMessage, res: http.ServerResponse) => void} play @param {string} [sessions] */
function gateway(socketPath, play, sessions = resolve(socketPath, "../../sessions.json")) {
  return http.createServer((req, res) => {
    const path = req.url || "/";
    if (!path.startsWith("/") || /[^\x21-\xff]/.test(path)) { res.writeHead(400).end(); return; }
    // Android's tailnet probe tests the lifetime of its tunnel, including during an app rollout.
    if (path === "/api/health" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end('{"ok":true}');
      return;
    }
    const out = headers(req.headers);
    const peer = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    const forwarded = req.headers["x-forwarded-for"];
    out["x-forwarded-for"] = (peer === "127.0.0.1" || peer === "::1") && forwarded ? forwarded : peer;
    delete out["x-forwarded-host"];
    delete out["x-forwarded-proto"];
    const route = req.method + " " + path.split("?")[0];
    const playback = ["GET /api/phone/audio", "GET /api/phone/commands", "POST /api/phone/state"].includes(route);
    let connected = false, detached = false;
    const unavailable = async () => {
      if (detached || res.destroyed) return;
      // A song can end during the swap. Only existing signed-in phones can
      // continue polling, reporting and reading audio. Never replay a POST.
      if (res.headersSent) { res.destroy(); return; }
      if (playback && (!connected || req.method === "GET") && await savedSession(sessions, req.headers.cookie)) {
        if (!res.destroyed) play(req, res);
        return;
      }
      res.writeHead(503, { "retry-after": "1", "cache-control": "no-store" }).end("Rouen is restarting");
    };
    const upstream = http.request({ socketPath, method: req.method, path, headers: out, agent: false }, reply => {
      if (reply.statusCode === 204 && reply.headers["x-rouen-stream"] === "1" &&
          req.method === "GET" && playback) {
        detached = true;
        reply.resume();
        if (!res.destroyed) play(req, res);
        return;
      }
      res.writeHead(reply.statusCode || 502, headers(reply.headers));
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    });
    upstream.once("error", unavailable);
    res.on("close", () => upstream.destroy());
    req.on("error", () => upstream.destroy());
    upstream.on("socket", socket => socket.once("connect", () => {
      connected = true;
      req.pipe(upstream);
    }));
  });
}

module.exports = { gateway };
