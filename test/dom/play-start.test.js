"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const harness = require("./harness");

const stub = `
localStorage.setItem("rra-zone","z1");
window.zone = { zone_id:"z1", display_name:"This phone", state:"paused",
  outputs:[{display_name:"This phone",output_id:"o"}],
  now_playing:{line1:"So What",line2:"Miles Davis",line3:"Kind of Blue",length:562,seek_position:92} };
window.sent = [];
window.__installFetch(function(u, opts) {
  if (u.includes("/api/zones")) return window.__json({zones:[window.zone]});
  if (u.includes("/api/zone-state")) return window.__json({zone:window.zone});
  if (u.includes("/api/status")) return window.__json({paired:true});
  if (u.includes("/api/control")) {
    window.sent.push(JSON.parse(opts.body).command);
    return window.__json({ok:true});
  }
});
`;

test("a pending Play gives immediate feedback and a second tap explicitly pauses", {skip:!harness.available}, () => {
  const r = harness.renderPage({ name:"play-start", stub, windowSize:"390x844", driver:`
    await window.__sleep(1700);
    const play = document.querySelector("#mt-playpause");
    play.click();
    T("pending",play.getAttribute("aria-busy"));
    await window.__sleep(100);
    play.click();
    await window.__sleep(300);
    T("asked",window.sent);
    T("settled",!play.hasAttribute("aria-busy"));
  ` });
  harness.assertNoPageError(assert,r);
  assert.equal(r.pending,"true");
  assert.deepEqual(r.asked,["playpause","pause"]);
  assert.ok(r.settled);
});

test("loading holds the reported time until playback starts and a cancelled start can stop", {skip:!harness.available}, () => {
  const r = harness.renderPage({ name:"play-loading-clock", stub, windowSize:"390x844", driver:`
    await window.__sleep(1700);
    const play = document.querySelector("#mt-playpause");
    const fill = document.querySelector("#mt-progress-fill");
    window.zone.state = "loading";
    play.click();
    await window.__sleep(500);
    T("start",fill.style.width);
    await window.__sleep(3000);
    T("loading",fill.style.width);
    T("pending",play.hasAttribute("aria-busy"));
    window.zone.state = "playing";
    await window.__sleep(3500);
    T("moving",parseFloat(fill.style.width));
    T("started",!play.hasAttribute("aria-busy"));
    window.zone.state = "loading";
    await window.__sleep(1800);
    play.click();
    window.zone.state = "stopped";
    await window.__sleep(1800);
    T("commands",window.sent);
    T("stopped",!play.hasAttribute("aria-busy"));
  ` });
  harness.assertNoPageError(assert,r);
  assert.equal(r.start,"16.37%");
  assert.equal(r.loading,r.start);
  assert.ok(r.pending && r.started && r.moving > parseFloat(r.start));
  assert.deepEqual(r.commands,["playpause","pause"]);
  assert.ok(r.stopped);
});
