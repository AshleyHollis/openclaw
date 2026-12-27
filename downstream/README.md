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

For early feedback on a prepared candidate with dependencies installed, run
`bash downstream/scripts/check-early.sh origin/main` from the repository root.
Use the exact local PR base SHA instead of `origin/main` to reproduce a specific
comparison. Run on the proposed merge tree for CI parity; the script neither
fetches the base nor constructs the merge. It collects provider branching,
session identity, schema reader floor and assertion safety failures. A pass
does not cover the remaining baseline checks, build or release validation.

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
