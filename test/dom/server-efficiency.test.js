"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const harness = require("./harness");

test("boot shares settings and update reads, overlaps pairing and respects a slow Home layout", () => {
  const r = harness.renderPage({ name: "server-start", windowSize: "390x844", budgetMs: 15000, stub: `
    window.__installFetch(function (url) {
      if (url === "/api/status") return window.__json({ paired: true });
      if (url === "/api/settings/home-rows") return new Promise(done => {
        window.finishLayout = () => done(window.__json({ rows: [{ id: "random", on: false }] }));
      });
      if (url === "/api/settings/labels") return new Promise(done => {
        window.finishLabels = () => done(window.__json({ enabled: true }));
      });
      if (url === "/api/settings/discover") return window.__json({}, 503);
      if (url === "/api/settings/display") return window.__json({ enabled: true, shelf: false });
      if (url === "/api/update/status") return window.__json({ current: "2.1.1", is_docker: true });
      if (url === "/api/zones") return window.__json({ zones: [] });
    });
  `, driver: `
    await window.__sleep(300);
    T("before", ["/api/status", "/api/zones", "/api/settings/discover"].map(window.__callsMatching));
    window.finishLayout();
    await window.__sleep(900);
    T("counts", ["/api/settings/display", "/api/update/status", "/api/settings/smart-picks"].map(window.__callsMatching));
    T("display", !document.getElementById("menu-item-display").classList.contains("hidden"));
    T("shelfOff", document.documentElement.classList.contains("no-shelf"));
    T("after", [window.__callsMatching("/api/zones"), window.__callsMatching("/api/random-albums")]);
    window.__applyFeatureMenu({ labels: false });
    window.finishLabels();
    T("version", document.getElementById("server-version").textContent);
    document.querySelector('.settings-nav-item[data-pane="system"]').click();
    await window.__sleep(300);
    T("stillOff", document.getElementById("menu-item-labels").classList.contains("hidden"));
    T("fresh", window.__callsMatching("/api/update/status"));
  ` });
  harness.assertNoPageError(assert, r);
  assert.deepEqual(r.before, [1, 0, 1]);
  assert.deepEqual(r.counts, [1, 1, 0]);
  assert.deepEqual(r.after, [1, 0]);
  assert.ok(r.display && r.shelfOff);
  assert.equal(r.version, "Server v2.1.1");
  assert.ok(r.stillOff);
  assert.ok(r.fresh > 1);
});

test("an unpinned paused display slows discovery and still picks up another playing zone", () => {
  const r = harness.renderPage({ name: "display-idle", page: "display", windowSize: "1280x800", budgetMs: 110000, stub: `
    window.__installFetch(function (url) {
      if (url === "/api/settings/display") return window.__json({ enabled: true });
      if (url === "/api/zones") return window.__json({ zones: [{ zone_id: "one", state: "paused" },
        { zone_id: "two", state: window.other ? "playing" : "paused" }] });
      if (url.startsWith("/api/zone-state")) return window.__json({ zone: { state: url.endsWith("two") ? "playing" : "paused" } });
    });
  `, driver: `
    await window.__sleep(29000);
    T("initial", window.__callsMatching("/api/zones"));
    await window.__sleep(60000);
    T("searches", window.__callsMatching("/api/zones") - 1);
    T("polls", window.__callsMatching("/api/zone-state?zone=one"));
    window.other = true;
    await window.__sleep(13000);
    T("switched", window.__callsMatching("/api/zone-state?zone=two"));
  ` });
  harness.assertNoPageError(assert, r);
  assert.equal(r.initial, 1);
  assert.equal(r.searches, 6);
  assert.ok(r.polls >= 44);
  assert.ok(r.switched > 0);
});

test("a hidden display stops zone reads and refreshes on return", () => {
  const r = harness.renderPage({ name: "display-hidden", page: "display", stub: `
    window.__installFetch(function (url) {
      if (url === "/api/settings/display") return window.__json({ enabled: true });
      if (url === "/api/zones") return window.__json({ zones: [{ zone_id: "one", state: "playing" }] });
      if (url.startsWith("/api/zone-state")) return window.__json({ zone: { state: "playing" } });
    });
  `, driver: `
    await window.__sleep(500);
    const polls = () => window.__callsMatching("/api/zone-state");
    const visibility = (hidden) => {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    T("first", polls());
    visibility(true);
    await window.__sleep(5000);
    T("hidden", polls());
    visibility(false);
    await window.__sleep(100);
    T("back", polls());
  ` });
  harness.assertNoPageError(assert, r);
  assert.deepEqual([r.first, r.hidden, r.back], [1, 1, 2]);
});
