// @ts-check
/*
 * live-sse.js — Shared Server-Sent Events client (/api/events): delivers zone changes and live revisions
 * immediately, cutting polling traffic and latency while keeping automatic fallback to polling when offline or
 * in environments without EventSource.
 */
(function rouenLiveSse() {
  "use strict";
  const W = /** @type {any} */ (window);
  /** @type {Set<(zones: string[]) => void>} */
  const zoneListeners = new Set();
  /** @type {Set<(rev: Record<string, any>) => void>} */
  const liveListeners = new Set();
  /** @type {EventSource | null} */
  let es = null;
  let open = false;
  /** @type {number | null} */
  let retryTimer = null;
  let backoff = 1000;

  function supported() {
    return typeof EventSource === "function" &&
      typeof location === "object" &&
      (location.protocol === "http:" || location.protocol === "https:") &&
      !document.documentElement.classList.contains("rouen-offline");
  }

  function close() {
    open = false;
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
    if (es) { try { es.close(); } catch (_e) { /* already closed */ } es = null; }
  }

  function schedule() {
    if (retryTimer !== null || document.hidden || !supported()) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      connect();
    }, backoff);
    backoff = Math.min(15000, backoff * 2);
  }

  function connect() {
    if (es || document.hidden || !supported()) return;
    try {
      const src = new EventSource("/api/events");
      es = src;
      src.onopen = () => {
        if (es !== src) return;
        open = true;
        // A dropped connection may have missed a transport change.
        for (const fn of zoneListeners) { try { fn(["*"]); } catch (_e) { /* isolate listener */ } }
        backoff = 1000;
      };
      src.addEventListener("zone", (ev) => {
        if (es !== src) return;
        let ids = ["*"];
        try {
          const j = JSON.parse(/** @type {MessageEvent} */ (ev).data || "{}");
          if (Array.isArray(j.zones)) ids = j.zones;
        } catch (_e) { /* malformed event payload — trigger generic refresh */ }
        for (const fn of zoneListeners) { try { fn(ids); } catch (_e) { /* isolate listener */ } }
      });
      src.addEventListener("live", (ev) => {
        if (es !== src) return;
        let rev = null;
        try {
          const j = JSON.parse(/** @type {MessageEvent} */ (ev).data || "{}");
          if (j && j.rev && typeof j.rev === "object") rev = j.rev;
        } catch (_e) { /* ignore malformed payload */ }
        if (!rev) return;
        for (const fn of liveListeners) { try { fn(rev); } catch (_e) { /* isolate listener */ } }
      });
      src.onerror = () => {
        if (es !== src) return;
        close();
        schedule();
      };
    } catch (_e) {
      close();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) close(); else { backoff = 1000; connect(); }
  });
  window.addEventListener("online", () => { if (!document.hidden) { backoff = 1000; connect(); } });
  window.addEventListener("offline", close);
  window.addEventListener("pageshow", (e) => { if (e.persisted && !document.hidden) { backoff = 1000; connect(); } });

  /** A burst of updates during a slow read needs just one more snapshot.
   * @param {() => Promise<void>} read */
  function coalesce(read) {
    let active = false, again = false;
    return async () => {
      if (active) { again = true; return; }
      active = true;
      try {
        do { again = false; await read(); } while (again && !document.hidden);
      } finally { active = false; }
    };
  }
  W.RouenEvents = {
    coalesce,
    /** @param {(zones: string[]) => void} fn */
    onZone(fn) { zoneListeners.add(fn); connect(); return () => zoneListeners.delete(fn); },
    /** @param {(rev: Record<string, any>) => void} fn */
    onLive(fn) { liveListeners.add(fn); connect(); return () => liveListeners.delete(fn); },
    isOpen: () => open,
    reconnect() { close(); backoff = 1000; connect(); },
  };
})();
