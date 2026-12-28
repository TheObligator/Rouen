"use strict";
// The server release waits for every suite and gate (dev/quality.md, 2.1.1-t84). The fork's workflows were cut down on
// 2026-12-15 and the full run went with them: server.yml named the test files it ran, 2 of the 15 phone suites among
// them, and a phone playback regression could be published with its own test failing.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
/** A job's own lines: from its name to the next job's. */
function job(text, name) {
  const at = text.indexOf("\n  " + name + ":\n");
  assert.ok(at >= 0, "no job " + name);
  const rest = text.slice(at + 1);
  const next = rest.slice(1).search(/\n {2}[\w-]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

test("nothing is published until the checks pass", () => {
  const server = read(".github/workflows/server.yml");
  assert.match(job(server, "checks"), /uses: \.\/\.github\/workflows\/checks\.yml/);
  const release = job(server, "release");
  assert.match(release, /\n {4}needs: checks\n/);
  assert.match(release, /gh release create/);
  // A condition with a status function would run the job after a failed check.
  assert.ok(!/always\(\)|failure\(\)|cancelled\(\)/.test(release));
  for (const f of ["server.yml", "checks.yml"]) assert.ok(!/continue-on-error/.test(read(".github/workflows/" + f)), f);
});

test("the checks are the whole suite and every gate, not a list of files", () => {
  const checks = read(".github/workflows/checks.yml");
  assert.match(checks, /\n {2}workflow_call:/);
  assert.match(job(checks, "tests"), /^ *run: npm test$/m);
  const gates = job(checks, "gates");
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts.test, "bash test/run.sh");
  // Each step of `npm run gates`, so a gate added there and not here fails.
  const names = [...pkg.scripts.gates.matchAll(/npm run (?:--silent )?(\w+)/g)].map((m) => m[1]);
  assert.ok(names.length >= 4, pkg.scripts.gates);
  // The whole line: `npm run lint || true` is no gate.
  for (const n of names) assert.match(gates, new RegExp("^ *(run: )?npm run " + n + "$", "m"), n);
  for (const f of ["tools/deploy/test_update.py", ".github/scripts/test_android_release.py"])
    assert.ok(gates.split("\n").includes("          python3 -B " + f), f);
  assert.ok(!/^ *(- )?if:/m.test(checks), "a skipped job or step counts as passed");
  assert.match(gates, /git describe --tags --match 'server-\*' --abbrev=0 HEAD\^/, "the baselines are compared with the last release");
});
