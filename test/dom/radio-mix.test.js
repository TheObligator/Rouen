"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const harness = require("./harness");
const { createTuning } = require("../../lib/radio-tuning");

test("radio mix saves numeric selections and restores defaults on a phone", t => {
  if (!harness.available) return t.skip("no chromium binary available");
  let data;
  createTuning(() => ({})).routes({
    get: (_, fn) => fn({}, { json: result => { data = result; } }), post() {}
  }, () => {});
  const r = harness.renderPage({
    name: "radio-mix", windowSize: "390x844",
    stub: `
      window.__installFetch(function(url, opts) {
        if (!url.includes("/api/radio/mix")) return;
        const data = ${JSON.stringify(data)};
        if (opts?.method === "POST") data.values = window.saved = JSON.parse(opts.body);
        return Promise.resolve(new Response(JSON.stringify(data)));
      });`,
    driver: `
      await window.__sleep(500);
      const panel = document.getElementById("radio-mix");
      panel.open = true;
      await window.__sleep(200);
      const fans = () => panel.querySelector('[name="fans"]');
      fans().value = "75";
      panel.querySelector('[name="albumCount"]').value = "50";
      panel.querySelector('[name="artistCount"]').value = "5";
      panel.querySelector('[type="submit"]').click();
      await window.__sleep(200);
      T("saved", window.saved.fans);
      T("counts", [window.saved.albumCount, window.saved.artistCount]);
      panel.querySelector('[type="button"]').click();
      T("reset", fans().value);
      T("message", panel.querySelector('[role="status"]').textContent);
    `
  });
  harness.assertNoPageError(assert, r);
  assert.equal(r.saved, 75);
  assert.deepEqual(r.counts, [50, 5]);
  assert.equal(r.reset, "0");
  assert.match(r.message, /Save/);
});
