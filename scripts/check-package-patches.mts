#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import YAML from "yaml";
import { pnpmLockfileDocuments } from "./lib/pnpm-lockfile-documents.mjs";
import { runAsScript } from "./lib/ts-guard-utils.mts";

const ALLOWED_PATCHED_DEPENDENCIES = new Map([
  ["@discord/embedded-app-sdk@2.5.0", "patches/@discord__embedded-app-sdk@2.5.0.patch"],
  ["acorn@8.19.0", "patches/acorn@8.19.0.patch"],
  ["@homebridge/ciao@1.3.12", "patches/@homebridge__ciao@1.3.12.patch"],
  ["proper-lockfile@4.1.2", "patches/proper-lockfile@4.1.2.patch"],
  ["@clawdbot/lobster@2026.10.1", "patches/@clawdbot__lobster@2026.10.1.patch"],
  ["@shinyoshiaki/binary-data@0.6.1", "patches/@shinyoshiaki__binary-data@0.6.1.patch"],
  ["playwright-core@1.66.0", "patches/playwright-core@1.66.0.patch"],
  ["chrome-devtools-mcp@1.12.0", "patches/chrome-devtools-mcp@1.12.0.patch"],
  ["@novnc/novnc@1.7.0", "patches/@novnc__novnc@1.7.0.patch"],
  ["vitest@5.0.5", "patches/vitest@5.0.5.patch"],
  ["tinyglobby@0.2.17", "patches/tinyglobby@0.2.17.patch"],
  ["baileys@7.0.0-rc14", "patches/baileys@7.0.0-rc14.patch"],
  ["matrix-js-sdk@44.0.0", "patches/matrix-js-sdk@44.0.0.patch"],
  ["ghostty-web@0.4.0", "patches/ghostty-web@0.4.0.patch"],
]);

const ALLOWED_PATCH_FILES = new Set(["patches/.gitkeep", ...ALLOWED_PATCHED_DEPENDENCIES.values()]);

const DOWNSTREAM_REPLAY_PATCHES = new Map([
  [
    "downstream/patches/2026.7.1-2/0001-fix-memory-disable-QMD-GPU-acceleration-by-default.patch",
    "22d17b6d1585d5241d38560e6b4f455468ae5b21fe20a007e05cd7b94c8029f9",
  ],
  [
    "downstream/patches/2026.7.1-2/0002-fix-package-include-Discord-runtime-in-distribution.patch",
    "202beb8cb9d71660d7f570d702bbede5a470953bdc0928d3114fe0387d1fd5d3",
  ],
  [
    "downstream/patches/2026.7.1-2/0003-fix-discord-pin-required-voice-runtime-dependencies.patch",
    "6115babd78206c44ecd30b3d42e1c1714e5643891913bf10d98dee60e1eeb364",
  ],
  [
    "downstream/patches/2026.7.1-2/0004-fix-agents-suppress-raw-JSONL-fallback-output.patch",
    "4ab935c69104a2362edabc2eff17f04613bfd4560c5081ea7af7dc68c9df587b",
  ],
  [
    "downstream/patches/2026.7.1-2/0005-fix-agents-expire-invalid-thinking-signature-session.patch",
    "47a9f96c84e5713df600ac39f23a1a169453278b0fd805bb8e2b7826e71bfe36",
  ],
  [
    "downstream/patches/2026.7.1-2/0006-fix-channels-use-CLI-identity-for-status-RPC.patch",
    "abe6078c4ab0825fa9f2b616954e6bf0ec3e4f5bea3ea980074b0aad93114ca2",
  ],
  [
    "downstream/patches/2026.7.1-2/0007-fix-codex-defer-plugin-state-until-runtime-use.patch",
    "11d5df26868aab81356919cff284cbd177d2d7508fea12711ec8706a1b3ca706",
  ],
  [
    "downstream/patches/2026.7.1-2/0008-fix-deps-restore-shrinkwrap-dependency-forks.patch",
    "edc91e3879f2c7f399b90a09432bba4614a482ae12137e558c9ccb5c1b0b6900",
  ],
  [
    "downstream/patches/2026.7.1-2/0009-fix-codex-accept-stable-correction-cohort-runtime.patch",
    "9ee3e87c681abdc070273beab7f51f9a57b174b9754912ee6bfd17c91ed35a7a",
  ],
  [
    "downstream/patches/2026.7.1-2/0010-fix-deps-normalize-scoped-shrinkwrap-overrides.patch",
    "87b4fba71d4367a085a7e00a983e61053bed41bc1bac767af22a6ad3eb23b2cb",
  ],
  [
    "downstream/patches/2026.7.1-2/0011-fix-deps-prefer-authoritative-shrinkwrap-policy.patch",
    "f1eb035f28319d3fbda96056ba144c8d11ed97a037a8c60af968a55949b8495a",
  ],
]);
const REPLAY_HASHES = new Set(DOWNSTREAM_REPLAY_PATCHES.values());

type PackagePatchViolation = { file: string; kind: string; detail: string };

function listTrackedFiles(cwd: string, patterns: string[]) {
  return execFileSync("git", ["ls-files", "-z", "--", ...patterns], {
    cwd,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean)
    .toSorted((left, right) => left.localeCompare(right));
}

function readRecordFile(cwd: string, relativePath: string, parse: (source: string) => unknown) {
  const filePath = path.join(cwd, relativePath);
  if (!fs.existsSync(filePath)) {
    return {};
  }
  return asRecord(parse(fs.readFileSync(filePath, "utf8")));
}

function matchesLockfilePatch(value: unknown, expected: string) {
  const entry = asRecord(value);
  const hash = typeof value === "string" ? value : entry.hash;
  return (
    (entry.path === undefined || entry.path === expected) &&
    typeof hash === "string" &&
    /^[a-f0-9]{64}$/u.test(hash) &&
    !REPLAY_HASHES.has(hash)
  );
}

function collectPatchedDependencyViolations(
  file: string,
  patchedDependencies: unknown,
  violations: PackagePatchViolation[],
  options: { allowLockfileHash?: boolean } = {},
) {
  for (const [specifier, patchPathOrHash] of Object.entries(asRecord(patchedDependencies))) {
    const expected = ALLOWED_PATCHED_DEPENDENCIES.get(specifier);
    if (
      expected !== undefined &&
      (patchPathOrHash === expected ||
        (options.allowLockfileHash && matchesLockfilePatch(patchPathOrHash, expected)))
    ) {
      continue;
    }
    violations.push({
      file,
      kind: "patchedDependency",
      detail: `${specifier} -> ${String(patchPathOrHash)}`,
    });
  }
}

function collectWorkspacePatchViolations(cwd: string, violations: PackagePatchViolation[]) {
  const workspace = readRecordFile(cwd, "pnpm-workspace.yaml", YAML.parse);
  collectPatchedDependencyViolations(
    "pnpm-workspace.yaml",
    workspace.patchedDependencies,
    violations,
  );
}

function collectLockfilePatchViolations(cwd: string, violations: PackagePatchViolation[]) {
  const filePath = path.join(cwd, "pnpm-lock.yaml");
  if (!fs.existsSync(filePath)) {
    return;
  }
  for (const document of Object.values(pnpmLockfileDocuments(fs.readFileSync(filePath, "utf8")))) {
    if (document === null) {
      continue;
    }
    const lockfile = asRecord(YAML.parse(document));
    collectPatchedDependencyViolations("pnpm-lock.yaml", lockfile.patchedDependencies, violations, {
      allowLockfileHash: true,
    });
  }
}

function collectPackageJsonPatchViolations(cwd: string, violations: PackagePatchViolation[]) {
  for (const relativePath of listTrackedFiles(cwd, ["*package.json"])) {
    const packageJson = readRecordFile(cwd, relativePath, JSON.parse);
    const patchedDependencies = asRecord(asRecord(packageJson.pnpm).patchedDependencies);
    for (const [specifier, patchPath] of Object.entries(patchedDependencies)) {
      violations.push({
        file: relativePath,
        kind: "packageJsonPatchedDependency",
        detail: `${specifier} -> ${String(patchPath)}`,
      });
    }
  }
}

function collectPatchFileViolations(cwd: string, violations: PackagePatchViolation[]) {
  const root = fs.realpathSync(cwd);
  for (const relativePath of listTrackedFiles(root, ["*.patch"])) {
    const file = path.join(root, relativePath);
    const pin = DOWNSTREAM_REPLAY_PATCHES.get(relativePath);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat && !pin) {
      continue;
    }
    if (
      (pin || ALLOWED_PATCH_FILES.has(relativePath)) &&
      stat?.isFile() &&
      fs.realpathSync(file) === file
    ) {
      const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      if (pin ? digest === pin && (stat.mode & 0o111) === 0 : !REPLAY_HASHES.has(digest)) {
        continue;
      }
    }
    violations.push({
      file: relativePath,
      kind: "patchFile",
      detail: pin ? "downstream replay patch changed" : "new package patch file",
    });
  }
}

export function collectPackagePatchViolations(cwd = process.cwd()) {
  const violations: PackagePatchViolation[] = [];
  collectWorkspacePatchViolations(cwd, violations);
  collectLockfilePatchViolations(cwd, violations);
  collectPackageJsonPatchViolations(cwd, violations);
  collectPatchFileViolations(cwd, violations);
  return violations;
}

export async function main() {
  const violations = collectPackagePatchViolations();
  if (violations.length === 0) {
    process.stdout.write(
      `PASS package patch guard: no new pnpm patches; ${ALLOWED_PATCHED_DEPENDENCIES.size} approved patches allowlisted.\n`,
    );
    return;
  }

  console.error(
    "FAIL package patch guard: new pnpm package patches are not allowed. Upstream the fix, publish a new package version, then bump the dependency instead.",
  );
  for (const violation of violations) {
    console.error(`- ${violation.file}: ${violation.kind}: ${violation.detail}`);
  }
  process.exitCode = 1;
}

runAsScript(import.meta.url, main);
