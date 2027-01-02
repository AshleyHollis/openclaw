# AshleyHollis OpenClaw downstream

This directory contains the public, reproducible overlay used to build the OpenClaw image for the TerraMaster NAS. It deliberately contains no NAS credentials, deployment credentials, Discord tokens, model credentials, or private infrastructure state.

Start downstream release work from the current remote `main`. Integrate the
reviewed upstream stable source and the applicable fork changes through a pull
request. Preserve the fork's review and build controls, and record how each
retained customization is implemented or superseded.

Merge the reviewed executable source before release rehearsal. Build production
artifacts from the exact pushed revisions in the protected CI lane. Record the
source SHAs, build runs, and immutable digests. Use feature-branch builds for PR
checks, and use the same qualified main-built artifacts for rehearsal and
cutover. Include these requirements in prompts that hand off release work.

The historical overlay below is based on upstream tag `v2026.9.6` at commit
`eb377ac59e6c9fd6c7705028034812becf00271b`. The retained downstream delta was
replayed from the verified private patch with SHA-256
`7B9951041B9B02C610D105BF2F3A5216294E80D221E5DB95454A8AD57F6DAE17`.
Use its manifests and workflows to reproduce that release family. Current
Life production images use the protected Upgrade Control release owner and
its independently reviewed source and artifact admissions.

The workflow is intentionally split into three trust boundaries:

1. `validate-downstream.yml` validates release manifests and proves that each patch series applies to its frozen source commit.
2. `build-downstream-artifact.yml` verifies the exact host, patched Codex, and pinned QMD runtime tarballs; freezes their upstream registry metadata; proves Codex registration, QMD CLI availability, and a scoped loopback RPC with registry networking disabled; then builds, scans, and optionally publishes the image with an SBOM and provenance attestation. QMD is a runtime tool, not an OpenClaw plugin, and its derivative tarball adds only a validated production shrinkwrap to `@tobilu/qmd@2.1.0`.
3. Patch repair is owner-attended and uses a ChatGPT-subscription-authenticated Codex app or CLI session against the frozen candidate checkout. GitHub Actions never receives an OpenAI Platform API key. The owner supplies only a sanitized failure summary, reviews the resulting diff, and lets the normal downstream validation workflow prove the repair before promotion. Application source and tests are the only standing repair scope; dependencies, workflows, downstream automation, infrastructure, security policy, secrets, and runtime changes still require fresh review.

For a headless or remote checkout, authenticate the CLI once with `codex login --device-auth` and require `codex login status` to report `Logged in using ChatGPT`. Run Codex interactively from the exact candidate checkout, or pass a reviewed prompt on standard input with `codex exec -`. Do not use `codex login --with-api-key`; never copy Codex OAuth state into GitHub Actions or another shared runner.

`releases/latest.json` is a pointer, not a deployment instruction. The private `nas-infra` repository promotes only manifests whose status is `qualified` and whose image reference contains a SHA-256 digest. A previously qualified artifact may be changed to `blocked` when a missed acceptance gate is discovered; `blockingIssues` records why it must not be selected.

## Local validation

Run the local preflight **before requesting expensive CI**, in a clean, trusted
checkout with dependencies already installed. Use a verified local base commit.
The original one-argument command checks a component, not the final integration:

```bash
bash downstream/scripts/check-early.sh "$base_sha"
```

For an integration, pin the **planned combined commit** independently of the
checkout. List every required tip, not just the last PR. For a selective backport
use `--require "$tip:path"` for each reviewed file instead of claiming the whole
tip was merged. The example uses a second clean worktree prepared at the exact
base and names one optional Node Vitest file:

```bash
bash downstream/scripts/check-early.sh "$base_sha" \
  --candidate "$combined_sha" --require "$release_tip" --require "$fix_tip" \
  --baseline "$base_worktree" --test test/scripts/ci-collect-checks.test.ts
```

- Use full commit IDs for the candidate and prerequisites. The base must be an
  ancestor. A required tip must be in the combined history, distinct from the
  candidate and not already in the base. An explicit file pin checks the blob
  and mode instead. Ancestry alone cannot detect a later revert; pin critical
  files too. The tool does not discover missing requirements, fetch, install,
  build a merge or dispatch CI.
- The four existing checks (provider branching, session identity, schema reader
  floor and assertion safety) run first. With `--baseline`, only failures are
  replayed on the base. Matching diagnostics are a triage hint, **not a waiver**
  or proof of a common cause. A changed test file is not compared.
- Repeat `--test` for distinct tracked files. Runs are serial, one worker per
  file, stopping on a failed prerequisite, interruption or incomplete report.
  The defaults are `--timeout-seconds 600` per command and `--min-free-mib 512`
  of sampled memory headroom (not a hard cap). After a stop, reduce the selection
  or use a larger worker. Never add partial attempts to a rerun.
- Diagnostics go to stderr. Keep stdout outside both worktrees: its JSON records
  the base, head, tree, scope, per-check outcomes and completed test count.
  Only a zero exit with `local: "passed"` verifies the selected local checks.
  Missing, skipped, interrupted or inconsistent test results and unhandled
  errors cannot pass. **CI passed** requires independent CI evidence for the
  intended integration; **release ready** also requires the release controls.
  This command always reports both as `not-assessed`.

```bash
node --test downstream/scripts/downstream-tools.node-test.mjs
node downstream/scripts/validate-release.mjs downstream/releases/2026.7.1-2.json
bash downstream/scripts/check-patch-series.sh downstream/patches/2026.7.1-2/series.json
```

The patch-series check uses a temporary worktree and never modifies the caller's checkout.

## Lifecycle-free correction packaging

Correction releases start from the verified official npm tarball extracted as a `package/` directory. After replacing only the qualified build output and approved package metadata, repack it without invoking npm lifecycle scripts:

```bash
bash downstream/scripts/repack-official-tarball.sh \
  /absolute/stage/package \
  /absolute/output/openclaw.tgz \
  "$SOURCE_DATE_EPOCH"
```

The repacker requires GNU tar, fixes ordering, timestamps, ownership, and portable modes, and uses timestamp-free gzip output. It rejects links, special files, hard-linked files, output inside the staged tree, and `workspace:`, `link:`, or `file:` runtime dependencies. Run it twice from the same staged tree and require identical SHA-256 values before exact-tarball install and smoke testing.
