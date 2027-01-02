"use strict";
// 2.0.9-t12: the wiring of the queue following the phone (dev/design/queue-transfer.md §2). The handover itself is
// tested in test/unit/phone-handover.test.js and the page in test/dom/transfer-prefs.test.js; this pins that the server
// mounts it with Roon's own move and that the phone app starts what asks for it.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { REPO_ROOT } = require("../lib/extract");

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

test("the server mounts the handover beside the phones, with Roon's transfer as the move (native first, 2.0.10-t9)", () => {
  const mount = read("lib/tailscale/mount.js");
  assert.match(mount, /const handover = createHandover\(\{ zones:o\.zones, devices, control:o\.control, transfer:o\.transfer,\s*settings:o\.settings,/);
  assert.match(mount, /mountHandover\(app, handover\);/);
  assert.match(mount, /look:createKeptQueue\(\{ phone:phoneZone, refresh:o\.refreshZone \}\)\.look/, "a phone back in Roon is taken for empty at its first report");
  assert.ok(!/handover\.pending\.away/.test(mount), "a phone seen away doesn't end its arrival");
  const index = read("index.js");
  assert.match(index, /heardElsewhere: listening\.heardElsewhere, refreshZone: require\("\.\/lib\/phone\/kept-queue"\)\.refreshFrom\(/);
  const away = index.slice(index.indexOf("const away = mountAway(app, {"));
  assert.match(away.slice(0, 1500), /transfer: radioTransfer\.transfer,/);
  // The devices' native-first transport (lib/routes/devices-first.js, native-remote.md §19.8): Transport::Transfer through
  // your server, the official transfer_zone otherwise, wrapped by radioTransfer.
  assert.match(index, /const radioTransfer = require\("\.\/lib\/radio-transfer"\)\.createRadioTransfer\(\{[\s\S]{0,200}move: \(from, to, done\) => devicesTransferFirst\(\)\.transfer_zone\(from, to, \(err\) => done\(err\)\)/,
    "radioTransfer is not given Roon's transfer through the devices' native-first transport");
});

test("Rouen for Android starts the handover with the way to Rouen", () => {
  const service = read("android/app/src/main/java/app/rouen/android/PlayerService.kt");
  assert.match(service, /Away\.start\(this\)[\s\S]{0,200}HomeAway\.start\(this\)/, "PlayerService does not start HomeAway after Away");
  const homeAway = read("android/app/src/main/java/app/rouen/android/HomeAway.kt");
  assert.match(homeAway, /"\/api\/phone\/take"|Handover\.TAKE/, "the app does not ask for the queue leaving home");
  assert.match(homeAway, /"\/api\/phone\/give"|Handover\.GIVE/, "the app does not give the queue back coming home");
  assert.match(homeAway, /private fun still\(\) \{\n\s+val c = app \?: return\n\s+\/\/[^\n]+\n\s+if \(!Away\.following\(\)\) return\n\s+val home = Away\.settled\(c\)/,
    "still at home is noted from a way that may be stale (Away.active), not one that has settled");
  assert.match(homeAway, /Intent\.ACTION_SCREEN_ON/, "the phone picked up is not noted at home");
  // 2.1.1-t90: a trip outlives the app, and only an answer ends it.
  assert.match(homeAway, /Handover\.crossing\(last, home, Handover\.owed\(Prefs\.awayAt\(c\), now\)\)/, "a trip Android closed the app on is forgotten");
  assert.match(homeAway, /if \(!home\) \{\n\s+Prefs\.setAwayAt\(c, now\)\n\s+HomeJob\.watch\(c,/, "being away is not kept, or Android not asked to wake the closed app");
  // 2.1.1-t91: the closed app is woken on Wi-Fi, in whichever package the player runs.
  for (const m of ["app", "player"]) {
    assert.match(read("android/" + m + "/src/main/AndroidManifest.xml"), /<service android:name="\.HomeJob" android:exported="true"\s+android:permission="android\.permission\.BIND_JOB_SERVICE" \/>/,
      "Android can't run HomeJob in " + m);
  }
  assert.match(homeAway, /if \(n == trip\) \{ if \(settled\) Prefs\.setAwayAt\(c, 0\) else late = true \}/, "a trip ends without an answer, or never");
  assert.match(homeAway, /if \(followed != Away\.follows && last == false\) last = null/, "a player stopped while away sees its next start at home as an arrival it saw");
  const away = read("android/app/src/main/java/app/rouen/android/Away.kt");
  assert.match(away, /private fun look\(c: Context, soon: Boolean = false, immediate: Boolean = false\) \{\n\s+val a = c\.applicationContext\n\s+asked\.incrementAndGet\(\)/,
    "a look asked for is not counted, so a way about to change reads as settled");
  assert.match(away, /current = a\n\s+settledAt = looking/, "a settled look is not counted");
});
