import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { collectPackagePatchViolations } from "../../scripts/check-package-patches.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv, writeJsonFile } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function writePatches(root: string, file: string, patches: readonly (readonly [string, string])[]) {
  const header = file === "pnpm-workspace.yaml" ? "packages:\n  - ." : "lockfileVersion: '9.0'";
  const rows = patches.map(([key, value]) => `  "${key}": "${value}"`);
  fixtureFiles(root).write(file, `${header}\npatchedDependencies:\n${rows.join("\n")}\n`);
}

function violation(file: string, kind: string, detail: string) {
  return { file, kind, detail };
}

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, env: createNestedGitEnv() });
}

function makeRepo() {
  const dir = tempDirs.make("openclaw-package-patches-");
  git(dir, ["init", "-q", "--initial-branch=main"]);
  writeJsonFile(path.join(dir, "package.json"), { name: "fixture" });
  writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages:\n  - .\n", "utf8");
  writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
  git(dir, ["add", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]);
  return dir;
}

const historyDir = "downstream/patches/2026.7.1-2";

function makeHistoryRepo() {
  const dir = makeRepo();
  const destination = path.join(dir, historyDir);
  cpSync(path.resolve(import.meta.dirname, "../..", historyDir), destination, { recursive: true });
  git(dir, ["add", historyDir]);
  const patches = readdirSync(destination)
    .filter((file) => file.endsWith(".patch"))
    .toSorted()
    .map((file) => `${historyDir}/${file}`);
  expect(patches).toHaveLength(11);
  return { dir, first: patches[0]!, second: patches[1]!, ...fixtureFiles(dir) };
}

it("accepts the exact downstream replay series, not new copies, edits or swapped files", () => {
  const { dir, first, second, write, read } = makeHistoryRepo();
  expect(collectPackagePatchViolations(dir)).toEqual([]);

  const extra = `${historyDir}/0012-copy.patch`;
  const original = read(first);
  write(extra, original);
  write(first, read(second));
  write(second, `${original}\n`);
  git(dir, ["add", historyDir]);
  expect(collectPackagePatchViolations(dir).map((entry) => entry.file)).toEqual([
    first,
    second,
    extra,
  ]);
});

it.runIf(process.platform !== "win32")("rejects symlinks even when the bytes match", () => {
  const { dir, first, file, write, read } = makeHistoryRepo();
  const copy = write("copy.txt", read(first));
  rmSync(file(first));
  symlinkSync(copy, file(first));
  const approved = "patches/acorn@8.19.0.patch";
  rmSync(write(approved, ""));
  symlinkSync(file(first), file(approved));
  git(dir, ["add", first, approved]);
  expect(collectPackagePatchViolations(dir).map((entry) => entry.file)).toEqual([first, approved]);
});

it("does not allow a replay patch copied over an approved dependency file", () => {
  const { dir, first, read, write } = makeHistoryRepo();
  const approved = "patches/acorn@8.19.0.patch";
  write(approved, read(first));
  writePatches(dir, "pnpm-workspace.yaml", [["acorn@8.19.0", approved]]);
  git(dir, ["add", approved]);
  expect(collectPackagePatchViolations(dir).map((entry) => entry.file)).toEqual([approved]);
});

it("distinguishes an approved lockfile record from a replay digest", () => {
  const { dir, first, read, write } = makeHistoryRepo();
  const hash = createHash("sha256").update(read(first)).digest("hex");
  write(
    "pnpm-lock.yaml",
    `lockfileVersion: '9.0'
patchedDependencies:
  acorn@8.19.0:
    hash: "${"a".repeat(64)}"
    path: patches/acorn@8.19.0.patch
  vitest@5.0.5: "${hash}"
`,
  );
  expect(collectPackagePatchViolations(dir)).toEqual([
    violation("pnpm-lock.yaml", "patchedDependency", `vitest@5.0.5 -> ${hash}`),
  ]);
});

it("reports a missing tracked replay patch", () => {
  const { dir, first, file } = makeHistoryRepo();
  rmSync(file(first));
  expect(collectPackagePatchViolations(dir).map((entry) => entry.file)).toEqual([first]);
});

it("rejects downstream files as pnpm patches even under an approved specifier", () => {
  const { dir, first, write } = makeHistoryRepo();
  const specifier = "acorn@8.19.0";
  writePatches(dir, "pnpm-workspace.yaml", [[specifier, first]]);
  writeJsonFile(path.join(dir, "package.json"), {
    pnpm: { patchedDependencies: { [specifier]: first } },
  });
  write(
    "pnpm-lock.yaml",
    `---
lockfileVersion: '9.0'
patchedDependencies:
  ${specifier}: ./${first}
---
lockfileVersion: '9.0'
patchedDependencies:
  ${specifier}:
    hash: abc123
    path: ${first}
`,
  );
  expect(collectPackagePatchViolations(dir).map((entry) => entry.file)).toEqual([
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "pnpm-lock.yaml",
    "package.json",
  ]);
});

it("allows approved pnpm patches together", () => {
  const approvedPatches = [
    ["acorn@8.19.0", "patches/acorn@8.19.0.patch"],
    ["@homebridge/ciao@1.3.12", "patches/@homebridge__ciao@1.3.12.patch"],
    ["proper-lockfile@4.1.2", "patches/proper-lockfile@4.1.2.patch"],
    ["@clawdbot/lobster@2026.10.1", "patches/@clawdbot__lobster@2026.10.1.patch"],
    ["@shinyoshiaki/binary-data@0.6.1", "patches/@shinyoshiaki__binary-data@0.6.1.patch"],
    ["playwright-core@1.66.0", "patches/playwright-core@1.66.0.patch"],
    ["baileys@7.0.0-rc14", "patches/baileys@7.0.0-rc14.patch"],
    ["vitest@5.0.5", "patches/vitest@5.0.5.patch"],
    ["tinyglobby@0.2.17", "patches/tinyglobby@0.2.17.patch"],
    ["matrix-js-sdk@44.0.0", "patches/matrix-js-sdk@44.0.0.patch"],
    ["ghostty-web@0.4.0", "patches/ghostty-web@0.4.0.patch"],
  ] as const;
  const dir = makeRepo();
  const hash = "a9aea1790d2c65b1ae543c77faca4119bbfb91ee3b6ca6c38d1cad4f5702ada2";
  writePatches(dir, "pnpm-workspace.yaml", approvedPatches);
  const hashes = approvedPatches.map(([specifier]) => [specifier, hash] as const);
  writePatches(dir, "pnpm-lock.yaml", hashes);
  for (const [, patchPath] of approvedPatches) {
    fixtureFiles(dir).write(patchPath, "diff\n");
  }
  git(dir, ["add", "pnpm-workspace.yaml", "pnpm-lock.yaml", "patches"]);

  expect(collectPackagePatchViolations(dir)).toEqual([]);
});

it.each([
  ["left-pad@1.3.0", "patches/left-pad@1.3.0.patch"],
  ["tar@7.5.22", "patches/tar@7.5.22.patch"],
  ["apache-arrow@21.2.0", "patches/apache-arrow@21.2.0.patch"],
  ["baileys@7.0.0-rc12", "patches/baileys@7.0.0-rc12.patch"],
  ["baileys@7.0.0-rc13", "patches/baileys@7.0.0-rc13.patch"],
  ["matrix-js-sdk@42.4.1", "patches/matrix-js-sdk@42.4.1.patch"],
  ["matrix-js-sdk@43.0.0", "patches/matrix-js-sdk@43.0.0.patch"],
  ["matrix-js-sdk@44.0.0", "patches/matrix-js-sdk@44.0.0-other.patch"],
  ["tinyglobby@0.2.16", "patches/tinyglobby@0.2.16.patch"],
  ["tinyglobby@0.2.17", "patches/tinyglobby@0.2.17-other.patch"],
])("rejects unapproved workspace patch %s -> %s", (specifier, patchPath) => {
  const dir = makeRepo();
  writePatches(dir, "pnpm-workspace.yaml", [[specifier, patchPath]]);
  fixtureFiles(dir).write(patchPath, "diff\n");
  fixtureFiles(dir).write("fixtures/fixture.patch", "diff\n");
  git(dir, ["add", "pnpm-workspace.yaml", "patches", "fixtures"]);

  expect(collectPackagePatchViolations(dir)).toEqual([
    violation("pnpm-workspace.yaml", "patchedDependency", `${specifier} -> ${patchPath}`),
    violation("fixtures/fixture.patch", "patchFile", "new package patch file"),
    violation(patchPath, "patchFile", "new package patch file"),
  ]);
});

it.each([false, true])(
  "rejects lockfile and package-local patches with toolchain metadata %s",
  (withToolchain) => {
    const dir = makeRepo();
    writeJsonFile(path.join(dir, "package.json"), {
      pnpm: { patchedDependencies: { "nested@1.0.0": "patches/nested.patch" } },
    });
    fixtureFiles(dir).write(
      "pnpm-lock.yaml",
      `${withToolchain ? "---\nlockfileVersion: '9.0'\npatchedDependencies:\n  toolchain@1.0.0: toolhash\n---\n" : ""}lockfileVersion: '9.0'
patchedDependencies:
  hidden@1.0.0: abc123
`,
    );
    git(dir, ["add", "package.json", "pnpm-lock.yaml"]);

    expect(collectPackagePatchViolations(dir)).toEqual([
      ...(withToolchain
        ? [violation("pnpm-lock.yaml", "patchedDependency", "toolchain@1.0.0 -> toolhash")]
        : []),
      violation("pnpm-lock.yaml", "patchedDependency", "hidden@1.0.0 -> abc123"),
      violation(
        "package.json",
        "packageJsonPatchedDependency",
        "nested@1.0.0 -> patches/nested.patch",
      ),
    ]);
  },
);

it.each([
  "patches/@agentclientprotocol__claude-agent-acp@0.33.1.patch",
  "packages/deleted/package.json",
])("allows deletion of tracked patch inputs: %s", (file) => {
  const dir = makeRepo();
  writeJsonFile(path.join(dir, file), {
    pnpm: { patchedDependencies: { "deleted-only@1.0.0": "patches/deleted-only.patch" } },
  });
  git(dir, ["add", file]);
  rmSync(path.join(dir, file));

  expect(collectPackagePatchViolations(dir)).toEqual([]);
});
