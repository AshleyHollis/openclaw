// Exercise the public Bash entry point in clean Git worktrees. Only the downstream commands are fixtures.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasHeadroom, testOutcome } from "./check-early.mjs";

const dir = mkdtempSync(join(tmpdir(), "life-early-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const root = join(dir, "head");
const baseline = join(dir, "base");
const trace = join(dir, "trace");
const source = fileURLToPath(new URL("../../", import.meta.url));
const env = {
  HOME: dir,
  PATH: dir + ":" + process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_COMMITTER_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  TRACE: trace,
  BASELINE: baseline,
};
const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
function commit(name) {
  git("add", ".");
  git("commit", "-qm", name);
  return git("rev-parse", "HEAD");
}

mkdirSync(join(root, "scripts/lib"), { recursive: true });
mkdirSync(join(root, "downstream/scripts"), { recursive: true });
git("init", "-q", "-b", "main");
for (const file of ["scripts/ci-collect-checks.sh", "downstream/scripts/check-early.sh"]) {
  copyFileSync(join(source, file), join(root, file));
}
for (const file of ["scripts/lib/shrink-ratchet.mts", "downstream/scripts/check-early.mjs"]) {
  symlinkSync(join(source, file), join(root, file));
}
writeFileSync(
  join(dir, "pnpm"),
  `#!/usr/bin/env bash
set -eu
test "$COREPACK_ENABLE_NETWORK/$npm_config_offline/$GIT_NO_LAZY_FETCH" = 0/true/1
side=head
if [[ "$PWD" = "$BASELINE" ]]; then side=base;fi
echo "$side $*" >> "$TRACE"
if [[ "$1" = check:provider-branching-ratchet ]]; then
  if [[ "$side" = base ]];then echo "$OLD";exit "$OLD_EXIT";fi
  if [[ "$EFFECT" = dirty ]];then echo changed >> input;fi
  echo "finding";exit "$FIRST"
fi
if [[ "$1" = check:session-identity-ratchet && "$side" = head && "$EFFECT" = second ]];then echo unrelated;exit 1;fi
`,
  { mode: 0o755 },
);
writeFileSync(
  join(root, "scripts/run-vitest.mjs"),
  String.raw`
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const file = args.at(-1);
appendFileSync(process.env.TRACE, "test " + file + "\n");
if (!args.includes("--maxWorkers=1") || !args.includes("--no-file-parallelism")) process.exit(2);
const out = args.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);
const data = JSON.parse(process.env.FIXTURES)[file];
writeFileSync(out, JSON.stringify(data.report));
if (data.capture) writeFileSync(out + ".capture.json", JSON.stringify(data.capture));
console.log("Tests 64 passed");
process.exitCode = data.code;
`,
);
function fixture(file, n) {
  const name = join(root, file);
  const assertionResults = Array.from({ length: n }, () => ({
    fullName: "same label",
    status: "passed",
    failureMessages: [],
  }));
  const report = {
    success: true,
    numTotalTests: n,
    numPassedTests: n,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    numPendingTestSuites: 0,
    numTotalTestSuites: 1,
    numPassedTestSuites: 1,
    numFailedTestSuites: 0,
    testResults: [{ name, status: "passed", assertionResults }],
  };
  const capture = {
    modules: [{ file: name, name: "unit" }],
    ignoreUnhandledErrors: false,
    processTimedOut: false,
    ended: { reason: "passed", failedModules: 0, unhandledErrors: 0, suiteErrors: 0 },
  };
  return { report, capture, code: 0 };
}
for (const file of ["30.test.ts", "33.test.ts", "29.test.ts", "input"]) {
  writeFileSync(join(root, file), "base\n");
}
const base = commit("base");
git("worktree", "add", "-q", "--detach", baseline, base);
writeFileSync(join(root, "input"), "reviewed\n");
const tip = commit("prerequisite");
const backport = git(
  "commit-tree",
  git("rev-parse", tip + "^{tree}"),
  "-p",
  base,
  "-m",
  "separate reviewed source",
);
writeFileSync(join(root, "combined"), "combined\n");
const head = commit("integration");
const pins = ["--candidate", head, "--require", tip];
const focus = ["--test", "30.test.ts"];
function run(args = [], options = {}) {
  writeFileSync(trace, "");
  const cmd = spawnSync("bash", ["downstream/scripts/check-early.sh", base, ...args], {
    env: { ...env, FIRST: "0", OLD: "finding", OLD_EXIT: "1", EFFECT: "", ...options },
    cwd: root,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.ifError(cmd.error);
  const lines = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean);
  const output = cmd.stdout.trim();
  return {
    code: cmd.status,
    lines,
    report: output.startsWith("{") ? JSON.parse(output) : null,
    err: cmd.stderr,
  };
}

test("one-argument mode retains all four exact checks, never claiming integration, CI or release", () => {
  const { code, lines, report, err } = run();
  assert.equal(code, 0, err);
  const ratchet = " --base " + base + " --no-merge-base";
  assert.deepEqual(lines, [
    "head check:provider-branching-ratchet" + ratchet,
    "head check:session-identity-ratchet" + ratchet,
    "head check:schema-reader-floor " + base,
    "head check:assertion-safety" + ratchet,
  ]);
  assert.equal(report.scope, "component");
  assert.equal(report.local, "passed");
  assert.equal(report.ci, "not-assessed");
  assert.equal(report.release, "not-assessed");
  assert.equal(report.tree, git("rev-parse", "HEAD^{tree}"));
});

test("a dirty checkout cannot pass as a committed tree, even if a check introduces the edit", () => {
  try {
    appendFileSync(join(root, "input"), "local\n");
    const dirty = run();
    assert.notEqual(dirty.code, 0);
    assert.deepEqual(dirty.lines, []);
    git("restore", "input");
    const changed = run(pins, { EFFECT: "dirty" });
    assert.notEqual(changed.code, 0);
    assert.notEqual(changed.report?.local, "passed");
  } finally {
    git("restore", "input");
  }
});

test("rejects prerequisite-only, stale or missing integration inputs before admitting work", () => {
  for (const args of [
    ["--candidate", tip, "--require", tip],
    ["--candidate", head],
    ["--require", tip],
    ["--candidate", head, "--require", head],
    ["--candidate", head, "--require", base],
    [...pins, "--require", backport],
    [...pins, "--require", backport + ":combined"],
    [...pins, "--baseline", root],
    [...focus, ...focus],
    ["--test", "../30.test.ts"],
    ["--test", "absent.test.ts"],
  ]) {
    const { code, lines } = run(args);
    assert.notEqual(code, 0, JSON.stringify(args));
    assert.deepEqual(lines, [], JSON.stringify(args));
  }
});

test("failure comparison is per check, distinguishes diagnostics, and never waives a failure", () => {
  for (const [OLD, OLD_EXIT, expected] of [
    ["finding", "1", "same-diagnostic"],
    ["different", "1", "different-diagnostic"],
    ["", "0", "base-passed"],
  ]) {
    const { code, lines, report, err } = run([...pins, "--baseline", baseline, ...focus], {
      FIRST: "1",
      OLD,
      OLD_EXIT,
      EFFECT: "second",
    });
    assert.equal(code, 1, err);
    assert.equal(lines.filter((line) => line.startsWith("head ")).length, 4);
    assert.equal(lines.filter((line) => line.startsWith("base ")).length, 2);
    assert.ok(!lines.some((line) => line.startsWith("test ")));
    assert.equal(report.checks[0].comparison, expected);
    assert.equal(report.checks[1].comparison, "base-passed");
    assert.equal(report.local, "failed");
  }
});

test("a finite memory ceiling is not proof of available headroom", () => {
  const sample = { usageKnown: true, availableBytes: 512, limitBytes: 512 };
  assert.equal(hasHeadroom(sample, 512), true);
  for (const change of [
    { usageKnown: false },
    { availableBytes: null },
    { availableBytes: 511 },
    { limitBytes: null },
    { limitBytes: 511 },
  ]) {
    assert.equal(hasHeadroom({ ...sample, ...change }, 512), false);
  }
});

test("deadlines, signals and insufficient memory stop admission, including baseline retries", () => {
  for (const code of [124, 137]) {
    const result = run([...pins, "--baseline", baseline], { FIRST: String(code) });
    assert.equal(result.code, code, result.err);
    assert.equal(result.lines.length, 1);
    assert.equal(result.report.local, "incomplete");
  }
  const starved = run(["--min-free-mib", "1000000000"]);
  assert.notEqual(starved.code, 0);
  assert.deepEqual(starved.lines, []);
  assert.equal(starved.report.local, "incomplete");
});

test("64 interrupted rows contribute nothing; three disjoint, completed files count 92, not 156", () => {
  const args = [
    ...pins,
    "--require",
    backport + ":input",
    ...focus,
    "--test",
    "33.test.ts",
    "--test",
    "29.test.ts",
  ];
  const stopped = run(args, {
    FIXTURES: JSON.stringify({ "30.test.ts": { ...fixture("30.test.ts", 64), code: 124 } }),
  });
  assert.equal(stopped.code, 124, stopped.err);
  assert.equal(stopped.report.passedTests, 0);
  assert.equal(stopped.lines.filter((line) => line.startsWith("test ")).length, 1);
  const files = {
    "30.test.ts": fixture("30.test.ts", 30),
    "33.test.ts": fixture("33.test.ts", 33),
    "29.test.ts": fixture("29.test.ts", 29),
  };
  const { code, report, err } = run(args, { FIXTURES: JSON.stringify(files) });
  assert.equal(code, 0, err);
  assert.equal(report.passedTests, 92);
  assert.equal(report.scope, "integration");
  assert.equal(report.local, "passed");
  assert.equal(report.head, head);
  assert.equal(report.ci, "not-assessed");
  assert.equal(report.release, "not-assessed");
});

test("green-looking output with an unhandled rejection or missing terminal capture gives no credit", () => {
  const file = focus[1];
  const data = fixture(file, 1);
  data.capture.ended.unhandledErrors = 1;
  for (const capture of [data.capture, null]) {
    const { code, report } = run(focus, {
      FIXTURES: JSON.stringify({ [file]: { ...data, capture } }),
    });
    assert.notEqual(code, 0);
    assert.equal(report.local, "incomplete");
    assert.equal(report.passedTests, 0);
  }
});

test("only complete and consistent results from exactly one requested test file count", () => {
  const file = focus[1];
  const check = ({ code, report, capture }) => testOutcome(root, file, code, report, capture);
  assert.deepEqual(check(fixture(file, 1)), { passed: 1 });
  assert.throws(() => check(fixture(file, 0)));
  for (const invalidate of [
    ({ capture }) => capture.ended.suiteErrors++,
    ({ capture }) => {
      capture.processTimedOut = true;
    },
    ({ capture }) => {
      capture.ended.reason = "interrupted";
    },
    ({ capture }) => {
      capture.modules[0].file = "other.test.ts";
    },
    ({ report }) => report.testResults.push(report.testResults[0]),
    ({ report }) => {
      report.testResults[0].assertionResults[0].status = "pending";
    },
    ({ report }) => report.numPassedTests++,
    ({ report }) => report.numFailedTestSuites++,
    ({ report }) => Reflect.deleteProperty(report, "numTotalTestSuites"),
    ({ report }) => Reflect.deleteProperty(report, "numPassedTestSuites"),
    ({ report }) => Object.assign(report, { numTotalTestSuites: 0 }),
    ({ report }) => Object.assign(report, { numTotalTestSuites: 0, numPassedTestSuites: 0 }),
    ({ report }) => Object.assign(report, { numTotalTestSuites: 0.5, numPassedTestSuites: 0.5 }),
  ]) {
    const data = fixture(file, 1);
    invalidate(data);
    assert.throws(() => check(data));
  }
});

test("equal failure counts or labels are not equivalent diagnostics", () => {
  const file = focus[1];
  const { report, capture } = fixture(file, 1);
  Object.assign(report, {
    success: false,
    numFailedTests: 1,
    numPassedTests: 0,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
  });
  Object.assign(capture.ended, { reason: "failed", failedModules: 1 });
  const result = report.testResults[0];
  result.status = "failed";
  const row = result.assertionResults[0];
  row.status = "failed";
  const diagnostic = (message) => {
    row.failureMessages = [message];
    return testOutcome(root, file, 1, report, capture).diagnostic;
  };
  const old = diagnostic("original");
  assert.notEqual(old, diagnostic("new"));
  row.fullName = "renamed";
  assert.notEqual(old, diagnostic("original"));
});
