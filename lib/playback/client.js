// @ts-check
"use strict";
const fragment = require("../phone/fragment");
const http = require("node:http");
const path = require("node:path");
const { createDevices } = require("../phone/devices");
const { createStallRecovery, emptyStart } = require("../phone/stall");
const { isAway } = require("../tailscale/routes");
const { reportedHealth } = require("../tailscale/node");

/** @param {any} app @param {string} dir @param {Parameters<typeof import("../tailscale/mount").mountAway>[1]} o
 * @param {boolean} enabled */
function connectPlayer(app, dir, o, enabled) {
  const socketPath = path.join(dir, "player.sock");
  const devices = createDevices({ host: o.host, makePlayer: () => { throw new Error("Only the playback service creates players"); } });
  const recovery = new Map();
  let pinned = (/** @type {string} */ _id) => false;
  let away = (/** @type {string} */ _id) => { /* handover installed before listening */ };
  let last = 0, issued = 0, lastSyncedAt = 0;
  /** @type {{ version: string | null, capabilities: string[] } | null} */
  let workerInfo = null;

  /** Only named operations below cross the socket. Never forward browser headers, paths or cookies.
   * @param {string} route @param {any} [body] @param {any} [req]
   * @returns {Promise<{code:number, data:any, current:boolean, empty?:string}>} */
  function request(route, body, req) {
    const headers = { "content-type": "application/json", "x-rouen-pending": req ? "0" : "1", "x-rouen-core": o.host() || "",
      "x-rouen-away": req && isAway(req) ? "1" : "0", "x-forwarded-for": req?.ip || "127.0.0.1" };
    return new Promise((resolve, reject) => {
      const call = http.request({ socketPath, path: route, method: body === undefined ? "GET" : "POST", headers }, reply => {
        let raw = "";
        reply.setEncoding("utf8");
        reply.on("data", chunk => { raw += chunk; });
        reply.on("error", reject);
        reply.on("end", () => {
          try { resolve({ code: reply.statusCode || 502, data: JSON.parse(raw), current: reply.headers["x-rouen-current"] === "1",
            empty: reply.headers["x-rouen-empty"]?.toString() }); }
          catch (e) { reject(e); }
        });
      });
      call.setTimeout((route === "/api/debug/phones" || route === "/continuation") && !req ? 500 : 35000, () => call.destroy(new Error("Playback service timed out")));
      call.on("error", reject);
      call.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  async function sync() {
    const n = ++issued;
    const pins = devices.list().map(d => d.device_id).filter(pinned);
    const { data } = await request("/registry", { pins });
    if (last < n) {
      devices.mirror(data.devices);
      if (data.worker && typeof data.worker === "object") workerInfo = data.worker;
      last = n;
      lastSyncedAt = Date.now();
    }
    return data.tailscale;
  }
  const maintenance = o.idleMs && require("./maintenance").listenMaintenance(dir, o.idleMs, async () => {
    const [status, phones] = await Promise.all([sync(), request("/api/debug/phones")]);
    if (phones.code !== 200) throw new Error("Phone state unavailable");
    return { status, phones: phones.data.phones };
  });
  devices.keepWhile = fn => { pinned = fn; };
  // Pending home transfers can rejoin an offline phone. Never supersede a
  // newer live connection with the pending transfer's stored device record.
  devices.hello = b => {
    request("/api/phone/hello", { device_id: b.device_id, name: b.name, quality: b.quality })
      .then(sync).catch(err => console.warn("[phone] pending transfer", err.message));
    return null;
  };
  const interval = setInterval(() => sync().catch(err => console.warn("[phone] registry", err.message)), 5000);
  interval.unref();
  const tailscale = { async start() {
    const status = await sync();
    if (status.enabled !== enabled) await request("/api/tailscale/enable", { on: enabled });
  } };

  /** @param {any} req @param {any} res @param {Function} next */
  async function refresh(req, res, next) {
    const id = req.method === "GET" ? req.query?.device_id : req.body?.device_id;
    const link = req.method === "GET" ? req.query?.link_id : req.body?.link_id;
    // Skip redundant socket round-trips on hot control/media/now paths when ownership is freshly mirrored.
    if (lastSyncedAt && Date.now() - lastSyncedAt < 4000 && id && devices.zoneName(id) && !devices.superseded(id, link)) {
      return next();
    }
    try { await sync(); next(); }
    catch { res.status(503).json({ error: "Playback service unavailable" }); }
  }
  for (const route of ["/api/phone/control", "/api/phone/media", "/api/phone/now"]) app.all(route, refresh);

  // Pinned workers predating the empty-session header expose the same timeline on
  // their private socket. Only consult it on a repeated zero-reserve startup.
  const dryStarts = new Map();
  /** @param {string} id @param {any} report @param {string | undefined} header */
  async function confirmedEmpty(id, report, header) {
    if (report?.state !== "buffering" || report.position !== 0 || report.buffered !== 0) {
      dryStarts.delete(id);
      return false;
    }
    if (header !== undefined) return header === "1";
    const prior = dryStarts.get(id);
    const same = prior?.session === report.session && prior?.link === report.link_id;
    const entry = { session: report.session, link: report.link_id, checked: same ? prior.checked : 0 };
    dryStarts.set(id, entry);
    if (!same || Date.now() - entry.checked < 500) return false;
    entry.checked = Date.now();
    try {
      const { data } = await request("/api/debug/phones");
      const p = data.phones?.find((/** @type {any} */ d) => d.device_id === id && d.online)?.player;
      return dryStarts.get(id) === entry && p?.session === report.session && !p.pending &&
        p.device?.state === "buffering" && p.device.position === 0 && emptyStart(p.timeline);
    } catch {
      return false; // The normal no-progress timer still handles an unavailable snapshot.
    }
  }

  // Older pinned workers have the same segment information on their
  // private socket. Only look it up on an explicit, bounded transition probe.
  const lastProbe = new Map();
  /** @param {string} id @param {any} body */
  async function nextFor(id, body) {
    const now = Date.now();
    if (now - (lastProbe.get(id) || 0) < 1500) return null;
    lastProbe.set(id, now);
    try {
      const { data } = await request("/api/debug/phones");
      const p = data.phones?.find((/** @type {any} */ d) => d.device_id === id && d.online)?.player;
      return require("../phone/next-cache").nextBoundary(p, body, true);
    } catch {
      return null; // Optional caching must never turn a valid report into a failure.
    }
  }

  /** @param {string} route */
  function forward(route) {
    return async (/** @type {any} */ req, /** @type {any} */ res) => {
      try {
        const get = req.method === "GET" || req.method === "HEAD";
        const body = get ? undefined : req.body || {};
        const query = get ? new URL(req.originalUrl, "http://localhost").search : "";
        const id = get ? req.query.device_id : body.device_id;
        const track = route === "/api/phone/state" && body.state === "playing" && o.media ?
          fragment.candidate(devices.zoneFor(id, o.zones()), o.media, body) : null;
        const payload = route === "/api/phone/state" ? { ...body,
          coreRemaining: require("../phone/stall").remainingMs(devices.zoneFor?.(id, o.zones?.() || {})) } : body;
        const reply = await request(route + query, payload, req);
        if (reply.code === 200) {
          if (route === "/api/phone/hello") await sync();
          if (route === "/api/debug/phones") require("../phone/song-clock").annotate(reply.data.phones, devices, o.zones());
          if (route === "/api/phone/state") devices.observePlayout(id, body, reply.data.playout, reply.data.playout ? o.zones() : {});
          if (route === "/api/phone/state" && reply.data.playout && process.env.ROUEN_PHONE_EDGE === "0")
            delete reply.data.playout.bytes;
          if (route === "/api/phone/state" && body.cache_next === true && body.state === "playing" &&
              reply.data.next_audio === undefined) reply.data.next_audio = await nextFor(id, body);
          if (route === "/api/phone/state" && o.media) {
            if (process.env.ROUEN_PHONE_EVENTS !== "0" && body.events === true && reply.data.epoch && reply.data.playout && !devices.superseded(id, body.link_id))
              reply.data.now = require("../phone/routes").phoneSample(devices, id, o.zones(), o.media);
            if (!recovery.has(id)) recovery.set(id, createStallRecovery({ zone: () => devices.zoneFor(id, o.zones()),
              media: o.media, control: o.control }, Date.now, line => console.log("[phone] " + line)));
            const report = reply.current ? body : null;
            if (track && report && reply.data.playout?.truncated) {
              try {
                const { data } = await request("/continuation", { id, session: body.session, link: body.link_id });
                if (fragment.seek(devices.zoneFor(id, o.zones()), o.media, report, track, data.target,
                  line => console.log("[phone] " + line))) reply.data.recovering = true;
              } catch { /* Older pinned workers retain ordinary stall recovery. */ }
            }
            const empty = await confirmedEmpty(id, report, reply.empty);
            if (recovery.get(id)(report, empty, reply.data.playout?.headerStalled === true, reply.data.playout?.truncated === true)) reply.data.recovering = true;
          }
          if (id && isAway(req) && route === "/api/phone/hello") away(id);
          if (route.startsWith("/api/tailscale") && Array.isArray(reply.data.health))
            reply.data.health = reportedHealth(reply.data.health);
          if (route.startsWith("/api/tailscale/") && typeof reply.data.enabled === "boolean")
            o.settings.save({ tailscaleEnabled: reply.data.enabled });
        }
        res.set("Cache-Control", "no-store").status(reply.code).json(reply.data);
      } catch (e) {
        console.warn("[phone]", route, e.message);
        res.status(503).json({ error: "Playback service unavailable" });
      }
    };
  }
  for (const route of ["/api/phone/hello", "/api/phone/state", "/api/tailscale/login", "/api/tailscale/logout", "/api/tailscale/enable"])
    app.post(route, forward(route));
  for (const route of ["/api/debug/phones", "/api/tailscale"]) app.get(route, forward(route));
  // Once approved, long polls and audio streams must outlive this process.
  app.get("/api/phone/commands", refresh, (/** @type {any} */ req, /** @type {any} */ res) => {
    const id = req.query.device_id;
    if (isAway(req) && devices.zoneName(id) && !devices.superseded(id, req.query.link_id)) away(id);
    res.set("x-rouen-stream", "1").status(204).end();
  });
  app.get("/api/phone/audio", (/** @type {any} */ _req, /** @type {any} */ res) =>
    res.set("x-rouen-stream", "1").status(204).end());
  return { devices, tailscale, worker: () => workerInfo, onAway(/** @type {(id: string) => void} */ fn) { away = fn; }, close() { clearInterval(interval); maintenance?.close(); } };
}

module.exports = { connectPlayer };
