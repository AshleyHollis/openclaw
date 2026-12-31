"""Bind a reviewed Windows case-alias result to the release's actual Git inputs."""

import hashlib
import subprocess
import sys

WORKFLOW = b".github/workflows/life-host.yml"
# The recorded job checked out the PR merge, whose tree equals the head tree.
JOB = "https://github.com/AshleyHollis/openclaw/actions/runs/52889113457/job/163736510527"
TESTED = "494d6a022a59164a35229214491d7cb7e8d23587"
EXPECTED = "00e07546b679eee8fecd9e7e0f694def26e74b9cc2cd334d177ca854148fa9b5"


def git(*args):
    return subprocess.check_output(["git", *args])


def fingerprint(tree, workflow):
    # Compare object IDs, file modes and raw names, not platform checkout bytes.
    # Keep runtime, dependencies, setup actions, test helpers and new files by default.
    digest = hashlib.sha256()
    for entry in tree.split(b"\0"):
        if not entry:
            continue
        path = entry.split(b"\t", 1)[1]
        if path.startswith((b".github/workflows/", b".github/codeql/", b"contributing/", b"docs/")):
            continue
        if path in {
            b".github/actionlint.yaml",
            b"downstream/scripts/check_media_case.py",
            b"downstream/scripts/test_media_case.py",
            b"scripts/ci-build-manifest.mjs",
            b"test/scripts/ci-life-linux.test.ts",
            b"test/scripts/release-workflow-handoff.test.ts",
        }:
            continue
        digest.update(entry + b"\0")
    # Only the job admission condition changed. Include workflow defaults, the
    # Windows runner, checkout, action parameters, test command and assertions.
    defaults, jobs = workflow.split(b"\njobs:\n")
    _, media = jobs.split(b"\n  media-case-alias:\n")
    admission, body = media.split(b"\n    runs-on: ", 1)
    for line in admission.splitlines():
        if not line.startswith((b"    if:", b"    #", b"      ")):
            raise ValueError("unexpected setting before Windows runner")
    digest.update(defaults + b"\0" + body)
    return digest.hexdigest()


def inputs_at(revision):
    return fingerprint(
        git("ls-tree", "-rz", "--full-tree", revision),
        git("show", revision + ":" + WORKFLOW.decode()),
    )


def main():
    actual = inputs_at("HEAD")
    print(f"Windows case-alias inputs: {actual}")
    if actual != EXPECTED:
        sys.exit("Changed inputs: run Life host comparison manually and review fresh Windows proof.")
    print(f"Unchanged inputs; reusing {TESTED} from {JOB}. Not a new Windows run.")


if __name__ == "__main__":
    main()
