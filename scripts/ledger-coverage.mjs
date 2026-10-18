#!/usr/bin/env node
// Ledger coverage + suite floor. Answers one question with one number:
// does every numbered lesson have a test that would catch its return?
//
// Convention it measures (established in sync_v3.rs, extend it always):
//   a regression test for ledger entry NN is named bugNN_* OR cites #NN.
// Not every entry can have one (pure UX/visual lessons) - those are listed,
// and humans decide; the script only fails on REGRESSIONS:
//   - a suite's test count drops below the blessed baseline
//   - coverage of previously-covered entries drops
// Usage: ledger-coverage.mjs          -> report + regression checks
//        ledger-coverage.mjs --bless  -> record current counts as the floor

import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const read = (p) => readFileSync(p.startsWith("/") ? p : join(root, p), "utf8");

// recursive file list, absolute paths
function filesUnder(dir, re) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p, re));
    else if (re.test(e.name)) out.push(p);
  }
  return out;
}

const TEST_SUITES = [
  ["server", "server", /\.rs$/, /#\[(tokio::)?test\]/g],
  ["extension", "extension/test", /\.test\.ts$/, /^\s*test\(/gm],
  ["web", "web/test", /\.test\.ts$/, /^\s*test\(/gm],
];

const TEST_DIRS = ["server/tests", "server/src", "extension/test", "web/test"];
const corpus = TEST_DIRS.flatMap((d) => filesUnder(join(root, d), /\.(rs|ts)$/))
  .map(read)
  .join("\n");

const tests = Object.fromEntries(
  TEST_SUITES.map(([name, dir, fileRe, symRe]) => [
    name,
    filesUnder(join(root, dir), fileRe).reduce((n, f) => n + (read(f).match(symRe) || []).length, 0),
  ]),
);

const ledger = read("docs/feedback-ledger.md");
const entries = [...ledger.matchAll(/^\|\s*(\d+)\s*\|\s*([^|]{0,64})/gm)].map(([, n, label]) => ({
  id: Number(n),
  label: label.trim(),
}));
const isCovered = ({ id }) => new RegExp(`bug${id}\\b|#${id}\\b`).test(corpus);
const covered = entries.filter(isCovered);
const uncovered = entries.filter((e) => !isCovered(e));

const report = { tests, covered: covered.length, total: entries.length };

if (process.argv.includes("--bless")) {
  writeFileSync(join(root, "scripts/.test-baseline.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`blessed: ${JSON.stringify(report)}`);
  process.exit(0);
}

console.log(`tests: server=${tests.server} extension=${tests.extension} web=${tests.web}`);
console.log(`ledger coverage: ${covered.length}/${entries.length} numbered lessons have a bugNN test or #NN citation`);
if (uncovered.length) {
  console.log(`uncovered (${uncovered.length}) - many are pure-UX lessons; keep it honest, not green:`);
  for (const e of uncovered) console.log(`  #${e.id}  ${e.label}`);
}

let fail = false;
const baselinePath = join(root, "scripts/.test-baseline.json");
if (existsSync(baselinePath)) {
  const base = JSON.parse(readFileSync(baselinePath, "utf8"));
  for (const k of Object.keys(tests))
    if (tests[k] < base.tests[k]) {
      console.error(`REGRESSION: ${k} suite shrank ${base.tests[k]} -> ${tests[k]}`);
      fail = true;
    }
  if (report.covered < base.covered) {
    console.error(`REGRESSION: coverage ${base.covered} -> ${report.covered}`);
    fail = true;
  }
  if (!fail)
    console.log(
      `floor ok (server>=${base.tests.server}, ext>=${base.tests.extension}, web>=${base.tests.web}, cover>=${base.covered})`,
    );
} else {
  console.log("no baseline yet - run: scripts/ledger-coverage.mjs --bless");
}
process.exit(fail ? 1 : 0);
