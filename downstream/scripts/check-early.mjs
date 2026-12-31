import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import { readProcessMemoryCapacity } from "../../scripts/lib/process-memory.mts";

const root = process.cwd();
const split = process.argv.indexOf("--", 2);
const ratchet = process.argv.slice(2, split);
const base = ratchet[1];
const summary = {
  base,
  scope: "component",
  local: "incomplete",
  ci: "not-assessed",
  release: "not-assessed",
  passedTests: 0,
  checks: [],
};

function git(cwd, ...args) {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30000,
  }).trim();
}

function verifyCheckout(cwd, expected) {
  assert(
    git(cwd, "rev-parse", "--show-toplevel") === cwd && git(cwd, "rev-parse", "HEAD") === expected,
    "Wrong or changed checkout: " + cwd,
  );
  assert(
    !git(cwd, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"),
    "Dirty checkout: " + cwd,
  );
}

function fileEntry(commit, file) {
  assert(
    file &&
      !file.startsWith("-") &&
      !path.isAbsolute(file) &&
      path.normalize(file) === file &&
      !file.startsWith("../"),
    "Expected a repository-relative file",
  );
  const entry = git(root, "ls-tree", "-z", commit, "--", file);
  assert(
    /^100(644|755) blob /.test(entry) && entry.endsWith("\t" + file + "\0"),
    "Missing regular file: " + file,
  );
  return entry;
}

function verifyInputs(head, candidate, required) {
  assert(git(root, "merge-base", base, head) === base, "Base is not integrated into HEAD");
  if (candidate === undefined && required.length === 0) {
    return;
  }
  assert(
    candidate === head && candidate !== base && required.length,
    "Pin the combined HEAD and supply its required inputs",
  );
  for (const input of required) {
    const [sha, ...parts] = input.split(":");
    assert(
      /^[a-f0-9]{40}$/.test(sha) &&
        sha !== head &&
        git(root, "cat-file", "-t", sha) === "commit" &&
        git(root, "merge-base", base, sha) !== sha,
      "Expected a distinct, non-base prerequisite: " + input,
    );
    if (parts.length) {
      const file = parts.join(":");
      assert(fileEntry(sha, file) === fileEntry(head, file), "Reviewed file differs: " + file);
    } else {
      assert(git(root, "merge-base", head, sha) === sha, "Missing prerequisite: " + sha);
    }
  }
  summary.scope = "integration";
  summary.required = required;
}

function positive(value, name, max = Number.MAX_SAFE_INTEGER) {
  assert(/^[1-9]\d*$/.test(value) && Number(value) <= max, "Invalid " + name);
  return Number(value);
}

// A terminal native report proves the assertions. The repository's second reporter
// also sees failures outside individual assertions (including after the last test).
export function testOutcome(cwd, file, code, report, capture) {
  const end = capture.ended;
  const module = capture.modules[0];
  const result = report.testResults[0];
  const expected = path.join(cwd, file);
  assert(
    Array.isArray(capture.modules) &&
      capture.modules.length === 1 &&
      module.file === expected &&
      module.name &&
      Array.isArray(report.testResults) &&
      report.testResults.length === 1 &&
      result.name === expected,
    "Unexpected or empty Vitest selection",
  );
  assert(
    capture.processTimedOut === false &&
      capture.ignoreUnhandledErrors === false &&
      end.unhandledErrors === 0 &&
      end.suiteErrors === 0,
    "Vitest timeout, suite error or unhandled error",
  );
  const rows = result.assertionResults;
  const red = rows.filter((row) => row.status === "failed");
  const passed = rows.filter((row) => row.status === "passed").length;
  const failed = red.length > 0;
  const {
    numTotalTestSuites: total,
    numPassedTestSuites: green,
    numFailedTestSuites: redSuites,
  } = report;
  assert(
    rows.length > 0 &&
      rows.every(
        (row) =>
          typeof row.fullName === "string" &&
          Array.isArray(row.failureMessages) &&
          (row.status === "failed"
            ? row.failureMessages.length > 0
            : row.failureMessages.length === 0),
      ) &&
      rows.length === passed + red.length &&
      report.numTotalTests === rows.length &&
      report.numPassedTests === passed &&
      report.numFailedTests === red.length &&
      report.numPendingTests === 0 &&
      report.numPendingTestSuites === 0 &&
      [total, green, redSuites].every((count) => Number.isSafeInteger(count) && count >= 0) &&
      total === green + redSuites &&
      (failed ? redSuites > 0 : redSuites === 0 && green > 0) &&
      report.numTodoTests === 0 &&
      report.success === !failed &&
      result.status === (failed ? "failed" : "passed") &&
      end.reason === result.status &&
      end.failedModules === Number(failed) &&
      code === Number(failed),
    "Incomplete or contradictory Vitest evidence",
  );
  return failed
    ? {
        diagnostic: JSON.stringify([
          module.name,
          red.map((row) => [row.fullName, row.failureMessages]),
        ]).replaceAll(cwd + "/", "<root>/"),
      }
    : { passed };
}

export function hasHeadroom({ usageKnown, availableBytes, limitBytes }, minimum) {
  return (
    usageKnown === true &&
    Number.isFinite(availableBytes) &&
    availableBytes >= minimum &&
    Number.isFinite(limitBytes) &&
    limitBytes >= minimum
  );
}

async function execute(check, cwd, output, limits) {
  const { file, args } = check;
  const command = file
    ? [
        process.execPath,
        "scripts/run-vitest.mjs",
        "run",
        "--maxWorkers=1",
        "--no-file-parallelism",
        "--reporter=default",
        "--reporter=json",
        "--reporter=" + path.join(cwd, "scripts/lib/vitest-report-capture.mts"),
        "--outputFile.json=" + output,
        file,
      ]
    : ["pnpm", ...args];
  const enough = () => hasHeadroom(readProcessMemoryCapacity({}), limits.minFree);
  assert(enough(), "Insufficient or unknown memory headroom");
  const control = new AbortController();
  const watch = setInterval(() => {
    if (!enough()) {
      control.abort(new Error("Low memory headroom"));
    }
  }, 500);
  // Compare only complete bounded diagnostics. Never interpret console test totals.
  let log = "";
  let code;
  try {
    code = await runManagedCommand({
      bin: command[0],
      args: command.slice(1),
      cwd,
      requireProcessTreeExit: true,
      timeoutForceKillOnLeaderExit: true,
      timeoutMs: limits.timeout,
      signal: control.signal,
      stdio: ["ignore", "pipe", "pipe"],
      onReady(child) {
        for (const stream of [child.stdout, child.stderr]) {
          stream.on("data", (data) => {
            process.stderr.write(data);
            if (!file && log.length <= 65536) {
              log += data;
            }
          });
        }
      },
    });
    control.signal.throwIfAborted();
  } finally {
    clearInterval(watch);
  }
  if (code >= 124) {
    throw Object.assign(new Error("Interrupted or unavailable command: " + code), { exit: code });
  }
  if (file) {
    const report = JSON.parse(readFileSync(output, "utf8"));
    const capture = JSON.parse(readFileSync(output + ".capture.json", "utf8"));
    return { code, ...testOutcome(cwd, file, code, report, capture) };
  }
  const diagnostic = log.length <= 65536 ? log.trim().replaceAll(cwd, "<root>") : "";
  return { code, diagnostic };
}

async function preflight(dir) {
  assert(
    split >= 0 &&
      ratchet[0] === "--base" &&
      /^[a-f0-9]{40}$/.test(base) &&
      (ratchet.length === 2 || (ratchet.length === 3 && ratchet[2] === "--no-merge-base")),
    "Use bash downstream/scripts/check-early.sh <base-commit> [options]",
  );
  const { values: opts } = parseArgs({
    args: process.argv.slice(split + 1),
    options: {
      candidate: { type: "string" },
      require: { type: "string", multiple: true, default: [] },
      baseline: { type: "string" },
      test: { type: "string", multiple: true, default: [] },
      "timeout-seconds": { type: "string", default: "600" },
      "min-free-mib": { type: "string", default: "512" },
    },
  });
  const limits = {
    timeout: 1000 * positive(opts["timeout-seconds"], "timeout", 2147483),
    minFree: 1048576 * positive(opts["min-free-mib"], "memory floor"),
  };
  const head = git(root, "rev-parse", "HEAD");
  summary.head = head;
  summary.tree = git(root, "rev-parse", head + "^{tree}");
  verifyCheckout(root, head);
  verifyInputs(head, opts.candidate, opts.require);
  const baseline = opts.baseline === undefined ? null : realpathSync(opts.baseline);
  if (baseline) {
    assert(baseline !== root, "Use a separate baseline worktree");
    verifyCheckout(baseline, base);
  }
  assert(new Set(opts.test).size === opts.test.length, "Duplicate test file");
  for (const file of opts.test) {
    fileEntry(head, file);
    assert(/\.(test|spec)\.[cm]?[jt]sx?$/.test(file), "Expected an explicit test file");
  }
  const plan = [
    { name: "provider-branching", args: ["check:provider-branching-ratchet", ...ratchet] },
    { name: "session-identity", args: ["check:session-identity-ratchet", ...ratchet] },
    { name: "schema-reader-floor", args: ["check:schema-reader-floor", base] },
    { name: "assertion-safety", args: ["check:assertion-safety", ...ratchet] },
    ...opts.test.map((file) => ({ name: file, file })),
  ];
  summary.checks = plan.map(({ name }) => ({ name, status: "not-run" }));
  let failed = false;
  let passed = 0;
  for (const [index, check] of plan.entries()) {
    if (check.file && failed) {
      break;
    }
    const row = summary.checks[index];
    row.status = "incomplete";
    console.error("[candidate]", check.name);
    const result = await execute(check, root, path.join(dir, "head-" + index), limits);
    verifyCheckout(root, head);
    row.status = result.code ? "failed" : "passed";
    if (!result.code) {
      passed += result.passed ?? 0;
      continue;
    }
    failed = true;
    row.comparison = "not-compared";
    if (!baseline) {
      continue;
    }
    if (
      check.file &&
      fileEntry(head, check.file) !== git(root, "ls-tree", "-z", base, "--", check.file)
    ) {
      row.comparison = "different-input";
      continue;
    }
    verifyCheckout(baseline, base);
    console.error("[baseline]", check.name);
    const prior = await execute(check, baseline, path.join(dir, "base-" + index), limits);
    verifyCheckout(baseline, base);
    verifyCheckout(root, head);
    row.comparison = !prior.code
      ? "base-passed"
      : !prior.diagnostic || !result.diagnostic
        ? "unknown"
        : prior.code === result.code && prior.diagnostic === result.diagnostic
          ? "same-diagnostic"
          : "different-diagnostic";
  }
  summary.passedTests = passed;
  summary.local = failed ? "failed" : "passed";
  return failed ? 1 : 0;
}

if (import.meta.main) {
  const temp = mkdtempSync(path.join(tmpdir(), "life-preflight-"));
  try {
    process.exitCode = await preflight(temp);
  } catch (error) {
    console.error("Preflight incomplete:", error.message);
    process.exitCode = error.code === "ETIMEDOUT" ? 124 : (error.exit ?? 2);
  } finally {
    rmSync(temp, { force: true, recursive: true });
    console.log(JSON.stringify(summary));
  }
}
