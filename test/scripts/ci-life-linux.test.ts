import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { detectChangedScope, writeGitHubOutput } from "../../scripts/ci-changed-scope.mjs";
import { createCiWorkflowPlanningFixtures } from "./ci-workflow-planning.test-support.js";
import {
  evaluateWorkflowCondition as admitted,
  evaluateWorkflowExpression as evaluate,
  readCiWorkflow,
  readWorkflow,
  readWorkflowOutputs,
  requiredWorkflowStep,
  type WorkflowStep,
} from "./ci-workflow.test-support.js";

const life = "AshleyHollis/openclaw";
const upstream = "openclaw/openclaw";
const sha = "a".repeat(40);
type Context = Parameters<typeof evaluate>[1];
const context = (eventName: Context["eventName"], repository = life): Context => ({
  eventName,
  repository,
  sha,
  runAttempt: 1,
  includeAndroid: true,
  releaseScope: "full",
  preflightOutputs: { validation_tier: "full", checkout_revision: sha },
  steps: { changed_scope: { outputs: { run_ios_screenshots: "true" } } },
  additionalNeeds: {
    scope: {
      result: "success",
      outputs: {
        unix: "true",
        windows: "true",
        linux_only: String(
          evaluate(jobs("website-installer-sync").scope.outputs.linux_only, {
            repository,
            eventName,
            runAttempt: 1,
          }),
        ),
      },
    },
  },
});
const jobs = (name: string) => readWorkflow(`.github/workflows/${name}.yml`).jobs;
const ci = readCiWorkflow().jobs;
const receipt = requiredWorkflowStep(ci["ci-gate"].steps, "Confirm validated workflow revision");
const screenshot = ci.preflight.outputs.run_ios_screenshots;
const manual = context("workflow_dispatch");

describe("Life Linux automatic checks", () => {
  it("does not issue a full-CI receipt on an ordinary full-tier Life dispatch", () => {
    expect(admitted(receipt.if, manual)).toBe(false);
    expect(admitted(receipt.if, context("workflow_dispatch", upstream))).toBe(true);
  });

  it.each(["pull_request", "push", "schedule"] as const)(
    "does not allocate Apple screenshots or confirm full CI on %s",
    (event) => {
      const manifest = (ci.preflight.steps as WorkflowStep[]).find(
        (step) => step.id === "manifest",
      );
      expect(manifest?.env?.OPENCLAW_CI_RUN_IOS_SCREENSHOTS).toBe(screenshot);
      expect(evaluate(screenshot, context(event))).toBe("false");
      expect(evaluate(screenshot, context(event, upstream))).toBe("true");
      expect(admitted(receipt.if, context(event))).toBe(false);
      expect(admitted(receipt.if, context(event, upstream))).toBe(true);
    },
  );

  it.each([
    ["linux-app", "test-macos"],
    ["linux-app", "test-windows-power"],
    ["website-installer-sync", "macos-installer"],
    ["website-installer-sync", "windows-installer"],
    ["macos-periphery", "scope"],
    ["apple-node-native", "swift"],
  ])("keeps %s / %s manual on Life only", (workflow, name) => {
    const gate = jobs(workflow)[name].if;
    expect(admitted(gate, context("pull_request"))).toBe(false);
    expect(admitted(gate, context("push"))).toBe(false);
    expect(admitted(gate, manual)).toBe(true);
    expect(admitted(gate, context("pull_request", upstream))).toBe(true);
  });

  it("keeps Linux installers, builds and release proof checks", () => {
    const pr = context("pull_request");
    expect(admitted(jobs("linux-app").build.if, pr)).toBe(true);
    expect(admitted(jobs("website-installer-sync")["linux-docker"].if, pr)).toBe(true);
    const host = jobs("life-host");
    expect(host.host.strategy.matrix.check).toEqual([
      "contracts",
      "authority",
      "persistence",
      "ui",
    ]);
    expect(
      requiredWorkflowStep(host.host.steps, "Check Windows media proof inputs for Life releases")
        .run,
    ).toContain("downstream/scripts/check_media_case.py");
    const media = host["media-case-alias"];
    expect(admitted(media.if, pr)).toBe(false);
    expect(admitted(media.if, manual)).toBe(true);
    expect(media["runs-on"]).toBe("windows-2025");
  });

  it("checks the chosen Darwin revision without triggering Swift", () => {
    const apple = jobs("apple-node-native");
    const darwin = jobs("pr-tooling-darwin").darwin;
    const optIn = { ...manual, inputs: { darwin_tooling_only: true } };
    expect(Boolean(admitted(apple["darwin-tooling"].if, manual))).toBe(false);
    expect(admitted(apple["darwin-tooling"].if, optIn)).toBe(true);
    expect(admitted(apple.swift.if, optIn)).toBe(false);
    expect(admitted(darwin.if, context("pull_request"))).toBe(false);
    expect(admitted(darwin.if, context("pull_request", upstream))).toBe(true);
    expect(admitted(darwin.if, optIn)).toBe(true);
    expect(evaluate(darwin.env.EXPECTED_HEAD, optIn)).toBe(sha);
    expect(evaluate(darwin.steps[0].with.ref, optIn)).toBe(sha);
  });

  it.each(["iroh-ffi", "iroh-node"])(
    "preserves every %s Linux row and native diagnostic",
    (name) => {
      const include = jobs(name).build.strategy.matrix.include;
      const rows = (ctx: Context) => evaluate(include, ctx) as { runner: string }[];
      const all = rows(context("pull_request", upstream));
      const linux = rows(context("pull_request"));
      expect(all.map(({ runner }) => runner)).toEqual(
        name === "iroh-ffi"
          ? ["ubuntu-24.04", "ubuntu-24.04", "xcode-27"]
          : ["ubuntu-24.04", "ubuntu-24.04-arm", "xcode-27", "windows-2025"],
      );
      expect(linux).toEqual(all.filter(({ runner }) => runner.startsWith("ubuntu-")));
      expect(rows(context("push"))).toEqual(linux);
      expect(rows(manual)).toEqual(all);
      if (name === "iroh-node") {
        expect(linux[0]).toMatchObject({ full: true, target: "x86_64-unknown-linux-gnu" });
      } else {
        expect(linux[1]).toMatchObject({ platform: "android" });
      }
    },
  );
});

describe("Life Linux upgrade selection", () => {
  const { runBundledManifest, readJsonOutput, tempDirs } = createCiWorkflowPlanningFixtures(
    afterEach,
    afterAll,
  );
  const upgrade = {
    eventName: "pull_request" as const,
    repository: life,
    runnerProfile: "github" as const,
    changedPaths: ["package.json", "src/focused.ts"],
  };
  const refs = {
    GITHUB_BASE_REF: "main",
    GITHUB_HEAD_REF: "release/life-example",
    GITHUB_SHA: sha,
    OPENCLAW_CI_CHANGED_BASE: "b".repeat(40),
    OPENCLAW_CI_WORKFLOW_REVISION: sha,
  };

  it("packs the broad upgrade plan without selecting only changed owners or losing the build", () => {
    const { outputs, summary } = runBundledManifest({ ...upgrade, scopeEnv: refs });
    expect(readJsonOutput(outputs, "checks_node_core_nondist_matrix").include).toMatchObject([
      {
        check_name: "bundled-node-plan",
        env: {
          OPENCLAW_CI_TEST_COMPACT_MODE: "pull-request",
          OPENCLAW_CI_TEST_RUNNER_BACKEND: "github",
        },
      },
    ]);
    expect(outputs.validation_tier).toBe("full");
    expect(outputs.run_build_artifacts).toBe("true");
    expect(summary).toContain("not cross-platform qualification");
  });

  it("packs an explicit full-scope file without narrowing coverage or ignoring the opt-out", () => {
    const output = path.join(tempDirs.make("life-scope-"), "scope.out");
    writeGitHubOutput(
      detectChangedScope([], "pull_request"),
      output,
      undefined,
      true,
      null,
      "pull_request",
    );
    const scope = readWorkflowOutputs(output);
    if (!scope.changed_paths_file || !scope.run_ui_tests || !scope.run_node) {
      throw new Error("Missing full-scope preflight outputs");
    }
    const scopeEnv = {
      ...refs,
      OPENCLAW_CI_CHANGED_PATHS_FILE: scope.changed_paths_file,
      OPENCLAW_CI_RUN_UI_TESTS: scope.run_ui_tests,
      OPENCLAW_CI_RUN_NODE: scope.run_node,
    };
    const { outputs } = runBundledManifest({ ...upgrade, changedPaths: null, scopeEnv });
    const { outputs: original } = runBundledManifest({
      ...upgrade,
      changedPaths: null,
      scopeEnv: { ...scopeEnv, OPENCLAW_CI_NODE_SELECTION: "full" },
    });
    expect(readJsonOutput(outputs, "checks_node_core_nondist_matrix").include).toMatchObject([
      { check_name: "bundled-node-plan", env: { OPENCLAW_CI_TEST_COMPACT_MODE: "pull-request" } },
    ]);
    expect(readJsonOutput(original, "checks_node_core_nondist_matrix").include).toMatchObject([
      { check_name: "bundled-node-plan", env: { OPENCLAW_CI_TEST_COMPACT_MODE: "full" } },
    ]);
    expect(outputs).toMatchObject({
      validation_tier: "full",
      run_build_artifacts: "true",
      run_ui_tests: "true",
    });
    expect({ ...outputs, checks_node_core_nondist_matrix: undefined }).toEqual({
      ...original,
      checks_node_core_nondist_matrix: undefined,
    });
  });

  it.each(["", "{", "false", "[]"])("does not treat %j as the full-scope fallback", (text) => {
    const file = path.join(tempDirs.make("life-invalid-"), "scope.json");
    if (text) {
      writeFileSync(file, text);
    }
    const { outputs } = runBundledManifest({
      ...upgrade,
      changedPaths: null,
      scopeEnv: { ...refs, OPENCLAW_CI_CHANGED_PATHS_FILE: file, OPENCLAW_CI_RUN_UI_TESTS: "true" },
    });
    expect(readJsonOutput(outputs, "checks_node_core_nondist_matrix").include).toMatchObject([
      { check_name: "bundled-node-plan", env: { OPENCLAW_CI_TEST_COMPACT_MODE: "full" } },
    ]);
  });

  const unpacked: [string, Parameters<typeof runBundledManifest>[0]][] = [
    ["ordinary branch", { scopeEnv: { GITHUB_HEAD_REF: "fix/example" } }],
    ["external PR", { scopeEnv: { OPENCLAW_CI_HEAD_REPOSITORY: "other/openclaw" } }],
    ["stale revision", { scopeEnv: { GITHUB_SHA: "c".repeat(40) } }],
    ["unknown diff", { changedPaths: null }],
    ["full label", { scopeEnv: { OPENCLAW_CI_FULL: "true" } }],
    ["full selection", { scopeEnv: { OPENCLAW_CI_NODE_SELECTION: "full" } }],
    ["manual dispatch", { eventName: "workflow_dispatch", historicalCompatibility: false }],
    ["other runner", { runnerProfile: "blacksmith" }],
  ];
  it.each(unpacked)("retains the original broad plan for %s", (_, options) => {
    const { outputs } = runBundledManifest({
      ...upgrade,
      ...options,
      scopeEnv: { ...refs, ...options?.scopeEnv },
    });
    expect(readJsonOutput(outputs, "checks_node_core_nondist_matrix").include).toMatchObject([
      { check_name: "bundled-node-plan", env: { OPENCLAW_CI_TEST_COMPACT_MODE: "full" } },
    ]);
  });
});
