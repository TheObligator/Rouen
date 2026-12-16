// @ts-check
/*
 * app-start.js — the app's start (moved out of app.js in 2.0.10-t31; dev/design/native-remote.md §19.27).
 *
 * The saved Home layout and /api/status load together. Pairing is retried until Rouen reaches your Roon server with
 * the extension, or by itself (`paired` is reached, §19.27, not "the whole library read"). Then the zones, Home (or a
 * filtered wall restored), and an album that was open.
 *
 * It never gives up (2.0.10-t31). Until then it asked thirty times, two seconds apart, and stopped for good: a server
 * that came back a minute later — a restart, an update, a library still being read — left every app saying "Still
 * not paired" until it was reloaded. Now: every two seconds for a minute, then every ten, saying so.
 *
 * window.RouenStart(h), called once by app.js with what it owns:
 *   layout         the saved Home layout, applied before the first paint
 *   hydrate        paint the last Home from cache; true when it did
 *   setBanner      app.js's banner (text, sticky)
 *   loadZones      the zones, read again every 15 s once started
 *   land           Home, or the filtered wall that survived a reload
 *   reopen         the album that was open, if any
 * window.RouenStart.timing: the waits. window.RouenStart.why(r): what a screen says for a 503 from a route that needs
 * the library.
 */
(function () {
  const timing = { fast: 2000, slow: 10000, fastTries: 30, zonesEvery: 15000 };
  const LOOKING = "Looking for your Roon server…";
  const STILL = "Rouen hasn’t reached your Roon server yet. It keeps trying — or enable Rouen in Roon → Settings → Extensions.";

  const W = /** @type {any} */ (window);

  /** @param {string} path */
  async function read(path) {
    try {
      const r = await fetch(path, { cache: "no-store" });
      return r.ok ? await r.json() : null;
    } catch (e) {
      return null; // Keep the markup or the last known state when offline.
    }
  }

  // Only the initial readers share these parsed answers. Settings, live changes
  // and update checks always read anew, even if a startup read is still pending.
  const boot = { display: read("/api/settings/display"), update: read("/api/update/status") };

  // A newer refresh or a settings edit supersedes an outstanding menu read.
  const pending = new Map();
  /** @param {string} key @param {Promise<any>} answer */
  async function feature(key, answer) {
    pending.set(key, answer);
    const value = await answer;
    if (pending.get(key) !== answer) return;
    pending.delete(key);
    if (value) W.__applyFeatureMenu({ [key]: !!value.enabled });
  }

  function menu(display = read("/api/settings/display")) {
    // Smart Picks is a Home row. Its availability comes from the layout.
    return Promise.all([
      feature("labels", read("/api/settings/labels")),
      feature("discover", read("/api/settings/discover")),
      feature("display", display)
    ]);
  }

  /** @param {any} h */
  async function start(h) {
    // The layout is server-persisted, so it is the same on every device. Read it before the first paint; on failure
    // the table's own default order stands, which is a working Home rather than a blank one.
    const layout = h.layout();
    let status = read("/api/status");
    void menu(boot.display);
    await layout;
    // Instant open: paint the last Home from cache before we've reconnected, so reopening the PWA shows content
    // immediately instead of reloading the whole screen. Skipped when a filtered wall is being restored, and when
    // there's nothing cached (first-ever launch) we fall back to the banner.
    if (!h.hydrate()) h.setBanner("Connecting to Roon…");
    for (let i = 0; ; i++) {
      const paired = (await status)?.paired;
      if (paired) {
        h.setBanner(null);
        await h.loadZones();
        h.land();
        h.reopen();
        setInterval(h.loadZones, timing.zonesEvery);
        return;
      }
      const slow = i >= timing.fastTries;
      h.setBanner(slow ? STILL : LOOKING, slow);
      await new Promise((r) => { setTimeout(r, slow ? timing.slow : timing.fast); });
      status = read("/api/status");
    }
  }

  /**
   * What a screen says for a 503 from a route that needs the library (§19.27): "Reading your library…" while the
   * server says it is read, else the server's own words.
   * @param {Response} r
   */
  async function why(r) {
    let e = "";
    try { e = String(((await r.json()) || {}).error || ""); } catch (x) {
      // A 503 that isn't JSON (a proxy's, say): said as the library being read, the usual cause of a 503 here.
    }
    return !e || e.startsWith("Reading your library") ? "Reading your library…" : e;
  }

  W.RouenStart = Object.assign(start, { timing, why, boot, read, menu,
    changed: (/** @type {string} */ key) => pending.delete(key)
  });
})();
