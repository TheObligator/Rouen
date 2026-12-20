// @ts-check
"use strict";
/*
 * events.js — Server-Sent Events hub (GET /api/events): pushes zone state changes and live revision bumps
 * immediately so web/PWA clients stay in sync without 1.5 s / 3 s polling lag.
 */

const PING_MS = 25000;
const ZONE_DEBOUNCE_MS = 40;
const LIVE_DEBOUNCE_MS = 100;

/**
 * @param {{ revisions: () => Record<string, any>, noteClient?: () => void }} deps
 */
function createEventHub(deps) {
  /** @type {Set<any>} */
  const clients = new Set();
  /** @type {Set<string>} */
  const dirtyZones = new Set();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let zoneTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let liveTimer = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let pingTimer = null;
  let lastRevJson = "";
  /** @type {ReturnType<typeof setInterval> | null} */
  let reconcile = null;

  /** @param {string} chunk */
  function broadcast(chunk) {
    for (const res of [...clients]) {
      if (res.destroyed || res.writableEnded) { clients.delete(res); continue; }
      try { res.write(chunk); }
      catch (_e) { clients.delete(res); /* client socket closed */ }
    }
  }

  function flushLive() {
    if (liveTimer) clearTimeout(liveTimer);
    liveTimer = null;
    if (!clients.size) return;
    const rev = deps.revisions();
    const json = JSON.stringify({ rev });
    if (json === lastRevJson) return;
    lastRevJson = json;
    broadcast("event: live\ndata: " + json + "\n\n");
  }

  function flushZones() {
    zoneTimer = null;
    if (!clients.size) { dirtyZones.clear(); return; }
    const ids = [...dirtyZones];
    dirtyZones.clear();
    broadcast("event: zone\ndata: " + JSON.stringify({ zones: ids }) + "\n\n");
    flushLive();
  }

  function ensurePing() {
    if (pingTimer) return;
    pingTimer = setInterval(() => {
      if (!clients.size) { clearInterval(pingTimer); pingTimer = null; return; }
      broadcast(": ping\n\n");
    }, PING_MS);
    if (typeof pingTimer.unref === "function") pingTimer.unref();
  }

  /** @param {any} app */
  function mount(app) {
    app.get("/api/events", (/** @type {any} */ req, /** @type {any} */ res) => {
      if (deps.noteClient) deps.noteClient();
      res.set("Content-Type", "text/event-stream; charset=utf-8");
      res.set("Cache-Control", "no-store");
      res.set("Connection", "keep-alive");
      res.set("X-Accel-Buffering", "no");
      req.socket?.setKeepAlive?.(true, 15000);
      res.flushHeaders?.();
      clients.add(res);
      ensurePing();
      const rev = deps.revisions();
      const json = JSON.stringify({ rev });
      // Only a broadcast advances the cursor of existing clients.
      if (clients.size === 1) lastRevJson = json;
      if (!reconcile) {
        reconcile = setInterval(() => {
          if (clients.size) flushLive();
          else if (reconcile) { clearInterval(reconcile); reconcile = null; }
        }, 750);
        reconcile.unref?.();
      }
      try { res.write("event: live\ndata: " + json + "\n\n"); }
      catch (_e) { clients.delete(res); return; /* disconnected immediately */ }
      res.once("close", () => { clients.delete(res); });
    });
  }

  /** @param {string} [zoneId] */
  function pushZone(zoneId) {
    if (!clients.size) return;
    dirtyZones.add(zoneId ? String(zoneId) : "*");
    if (!zoneTimer) {
      zoneTimer = setTimeout(flushZones, ZONE_DEBOUNCE_MS);
      if (typeof zoneTimer.unref === "function") zoneTimer.unref();
    }
  }

  function pushLive() {
    if (!clients.size || liveTimer) return;
    liveTimer = setTimeout(flushLive, LIVE_DEBOUNCE_MS);
    if (typeof liveTimer.unref === "function") liveTimer.unref();
  }

  function close() {
    if (reconcile) { clearInterval(reconcile); reconcile = null; }
    if (zoneTimer) { clearTimeout(zoneTimer); zoneTimer = null; }
    if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    for (const res of [...clients]) {
      try { res.end(); } catch (_e) { /* already ended */ }
    }
    clients.clear();
  }

  return { mount, pushZone, pushLive, close, get size() { return clients.size; } };
}

module.exports = { createEventHub };
