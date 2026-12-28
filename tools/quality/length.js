#!/usr/bin/env node
// @ts-check
"use strict";
// ---------------------------------------------------------------------------
// File-length ratchet (dev/quality.md, "File length").
//
// No code file may pass LIMIT lines. Files that were already over it when the
// gate came in are listed in length-baseline.json and may only SHRINK: a file
// that grows fails, and a file that shrank fails too until the smaller number
// is recorded (`npm run lines -- --ratchet`), so the allowance only ever
// tightens. A file that drops under the limit leaves the baseline for good.
//
// Kotlin (android/, since 2.1.1-t84) has the same limit and a baseline of its
// own, kotlin-length-baseline.json: PlayerService.kt went from 594 lines to
// 1,812 in eleven days while only the JavaScript was measured.
//
//   node tools/quality/length.js            check (exit 1 on any failure)
//   node tools/quality/length.js --ratchet  record shrunk / removed files
//   node tools/quality/length.js --report   also list every file over REPORT
// ---------------------------------------------------------------------------

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const LIMIT = 500;
const REPORT = 400;
const CODE = /\.(js|mjs|cjs|css|html)$/;
const KOTLIN = /\.kts?$/;
// Never part of the running app or its tests: the Pages site, the two
// historical tarballs, and HQPlayer's data profiles.
const IGNORED = /^(docs|old|data|lib\/hqp\/profiles)\/|(^|\/)node_modules\//;

const ROOT = path.resolve(__dirname, "..", "..");
/** Each kind of code and the baseline it is held to. */
const GROUPS = [
  { name: "length baseline", code: CODE, baseline: path.join(__dirname, "length-baseline.json") },
  { name: "Kotlin length baseline", code: KOTLIN, baseline: path.join(__dirname, "kotlin-length-baseline.json") },
];

/** Lines per file, counted like `wc -l`. */
function countLines(text) {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/**
 * The decision, free of I/O so it can be tested.
 * @param {Record<string, number>} counts
 * @param {Record<string, number>} baseline
 * @param {{limit?: number, report?: number}} [opts]
 */
function judge(counts, baseline, opts = {}) {
  const limit = opts.limit ?? LIMIT;
  const report = opts.report ?? REPORT;
  const failures = [];
  const reports = [];
  for (const file of Object.keys(counts).sort()) {
    const n = counts[file];
    const allowed = baseline[file];
    if (allowed === undefined) {
      if (n > limit) failures.push(`${file}: ${n} lines, over the ${limit}-line limit. Split it into modules.`);
      else if (n > report) reports.push(`${file}: ${n} lines`);
    } else if (n > allowed) {
      failures.push(`${file}: ${n} lines, up from ${allowed}. It is already over the limit and may only shrink: move code out before adding.`);
    } else if (n < allowed) {
      failures.push(`${file}: ${n} lines, down from ${allowed}. Good — run \`npm run lines -- --ratchet\` to record it.`);
    } else {
      reports.push(`${file}: ${n} lines (over the limit; may not grow)`);
    }
  }
  for (const file of Object.keys(baseline).sort()) {
    if (counts[file] === undefined) failures.push(`${file}: gone, but still in the baseline. Run \`npm run lines -- --ratchet\`.`);
  }
  return { failures, reports };
}

/** The baseline brought up to date: entries only shrink or disappear, never grow or appear. */
function ratchet(counts, baseline, opts = {}) {
  const limit = opts.limit ?? LIMIT;
  const next = /** @type {Record<string, number>} */ ({});
  for (const file of Object.keys(baseline).sort()) {
    const n = counts[file];
    if (n !== undefined && n > limit) next[file] = Math.min(n, baseline[file]);
  }
  return next;
}

/** @param {RegExp} code */
function trackedFiles(code) {
  // Tracked plus new-but-unignored, so a file is measured before it is added.
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"],
    { cwd: ROOT, encoding: "utf8" });
  return [...new Set(out.split("\n").filter((f) => f && code.test(f) && !IGNORED.test(f)))]
    .filter((f) => fs.existsSync(path.join(ROOT, f)));
}

/** @param {RegExp} code */
function measure(code) {
  const counts = /** @type {Record<string, number>} */ ({});
  for (const f of trackedFiles(code)) counts[f] = countLines(fs.readFileSync(path.join(ROOT, f), "utf8"));
  return counts;
}

/** @param {string[]} argv */
function main(argv) {
  /** @type {string[]} */
  const failures = [];
  let files = 0;
  for (const group of GROUPS) {
    const counts = measure(group.code);
    files += Object.keys(counts).length;
    let baseline = JSON.parse(fs.readFileSync(group.baseline, "utf8"));
    if (argv.includes("--ratchet")) {
      const next = ratchet(counts, baseline);
      fs.writeFileSync(group.baseline, JSON.stringify(next, null, 2) + "\n");
      console.log(`${group.name}: ${Object.keys(baseline).length} → ${Object.keys(next).length} entries`);
      baseline = next;
    }
    const judged = judge(counts, baseline);
    failures.push(...judged.failures);
    if (argv.includes("--report")) for (const r of judged.reports) console.log(`  ${r}`);
  }
  if (failures.length) {
    for (const f of failures) console.error(`[FAIL] ${f}`);
    return 1;
  }
  console.log(`[PASS] file length: ${files} files, none over ${LIMIT} lines outside the baseline, none grown`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { LIMIT, REPORT, CODE, KOTLIN, countLines, judge, ratchet };
