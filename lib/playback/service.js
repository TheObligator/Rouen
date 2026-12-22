// @ts-check
"use strict";
// Long-lived container. Only the gateway is public. The app forwards authenticated
// phone requests over a private socket, and owns all Roon extension operations.
const path = require("node:path");
const { createTailscaleNode } = require("../tailscale/node");
const { mountTailscale } = require("../tailscale/routes");
const { createDevices } = require("../phone/devices");
const { createPhonePlayer } = require("../phone/player");
const { emptyStart } = require("../phone/stall");
const { mountPhone } = require("../phone/routes");
const { gateway } = require("./gateway");
const { listenPrivate } = require("./listen");

const CAPABILITIES = Object.freeze(["rejoin", "range", "resume-play", "host-sync", "error-recovery"]);

/** @param {{ dir: string, port: number, tailscale: any, makePlayer: import("../phone/devices").DevicesDeps["makePlayer"], express: any, version?: string }} options */
function serve({ dir, port, tailscale, makePlayer, express, version }) {
  const api = express();
  api.set("trust proxy", "loopback");
  api.use(express.json({ limit: "1mb" }));
  let host = "";
  /** @type {Set<string>} */
  let pins = new Set();
  const devices = createDevices({ host: () => host, makePlayer });
  devices.keepWhile(id => pins.has(id));
  api.post("/continuation", (/** @type {any} */ req, /** @type {any} */ res) => {
    const { id, session, link } = req.body;
    res.json({ target: devices.superseded(id, link) ? null : devices.arm(id, session) });
  });
  api.post("/registry", (/** @type {any} */ req, /** @type {any} */ res) => {
    const core = req.headers["x-rouen-core"];
    if (core) { host = core; devices.syncHost(core); }
    pins = new Set(req.body.pins);
    res.json({ devices: devices.registry(), tailscale: tailscale.status(),
      worker: { version: version || null, capabilities: CAPABILITIES } });
  });
  api.post("/api/phone/hello", (/** @type {any} */ req, /** @type {any} */ res, /** @type {Function} */ next) => {
    if (req.headers["x-rouen-pending"] === "1" && devices.registry().some(d => d.online && d.device_id === req.body.device_id))
      return res.status(409).json({ error: "Phone already online" });
    const core = req.headers["x-rouen-core"];
    if (core) host = core;
    next();
  });
  mountTailscale(api, { tailscale, lite: false });
  mountPhone(api, { devices, zones: () => ({}), away: req => req.headers["x-rouen-away"] === "1",
    onReport(res, id, session) {
      if (!devices.canRecover(id, session)) return;
      res.set("x-rouen-current", "1");
      const stream = devices.session(id, session);
      res.set("x-rouen-empty", emptyStart(stream?.timeline?.(), stream) ? "1" : "0");
    },
    coreHost: () => host, awayAddress: () => tailscale.address(),
    control: (_id, _op, done) => done("Controls belong to the app") });
  const socket = listenPrivate(path.join(dir, "player.sock"), api);
  // The gateway only passes authenticated playback routes into this API.
  const entry = gateway(path.join(dir, "app.sock"), (req, res) => api(req, res));
  entry.listen(port);
  return { entry, socket, devices };
}

if (require.main === module) {
  const dir = process.env.ROUEN_PLAYBACK_DIR;
  if (!dir) throw new Error("Set ROUEN_PLAYBACK_DIR to the shared socket directory");
  const port = Number(process.env.PORT || 3399);
  const data = path.dirname(dir);
  const runtime = require("node:module").createRequire(__filename);
  const version = runtime("../../package.json").version;
  const fs = require("node:fs");
  const flag = path.join(dir, "tailscale-enabled");
  let enabled = fs.existsSync(flag) && fs.readFileSync(flag, "utf8") === "1";
  const tailscale = createTailscaleNode({ bin: "/usr/local/bin/musicdnet", dir: path.join(data, "tailscale"),
    port, version, enabled: () => enabled, setEnabled: value => { fs.writeFileSync(flag, value ? "1" : "0"); enabled = value; }, log: console.log });
  const worker = serve({ dir, port, tailscale, express: runtime("express"), version,
    makePlayer: (p, send) => createPhonePlayer({ dir: path.join(data, "phone"), ffmpeg: () => runtime("ffmpeg-static"),
      version, send, log: line => console.log("[phone] " + line) }, p) });
  process.once("SIGTERM", () => {
    worker.entry.close();
    worker.socket.close();
    worker.devices.stopAll();
    tailscale.stop();
    // Do not spend Docker's entire stop timeout on abandoned polls.
    setTimeout(() => process.exit(0), 4000).unref();
  });
  tailscale.start().catch(e => console.error("Tailscale startup failed", e));
}

module.exports = { serve };
