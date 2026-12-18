// @ts-check
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

/** Only the two containers with this volume can reach the app and player sockets.
 * @param {string} file @param {any} handler @param {() => void} [ready] */
function listenPrivate(file, handler, ready) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.rmSync(file, { force: true });
  const server = http.createServer((req, res) => {
    // Express trusts the gateway's sanitized forwarding address only on loopback.
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1", configurable: true });
    handler(req, res);
  });
  return server.listen(file, ready);
}

/** @param {any} app @param {number} port @param {any} ts @param {() => void} ready */
function listen(app, port, ts, ready) {
  function started() {
    console.log("Rouen UI listening on port " + port);
    ts.start().catch((/** @type {Error} */ e) => console.log("[tailscale] couldn't start: " + e.message));
    ready();
  }
  const dir = process.env.ROUEN_PLAYBACK_DIR;
  return dir ? listenPrivate(path.join(dir, "app.sock"), app, started) : app.listen(port, started);
}

module.exports = { listenPrivate, listen };
