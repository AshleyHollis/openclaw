import unittest

from check_media_case import fingerprint


class CaseProofTest(unittest.TestCase):
    workflow = (
        b"name: Life\njobs:\n  host:\n    runs-on: ubuntu\n  media-case-alias:\n"
        b"    if: manual\n    runs-on: windows-2025\n    steps: [assertions]\n"
    )
    tree = b"100644 blob abc\tsrc/media/inbound-original-custody.test.ts\0"

    def test_changes_invalidate_proof(self):
        expected = fingerprint(self.tree, self.workflow)
        for path in [
            b"src/media/store.ts",
            b".github/actions/setup-node-env/action.yml",
            b"pnpm-lock.yaml",
            b"scripts/run-vitest.mjs",
            b"vitest.config.ts",
            b"test/helpers/new.ts",
            b"unrecognized",
        ]:
            with self.subTest(path=path):
                self.assertNotEqual(
                    expected, fingerprint(self.tree + b"100644 blob abc\t" + path + b"\0", self.workflow)
                )
        for token in (b"abc", b"100644", b"custody"):
            self.assertNotEqual(expected, fingerprint(self.tree.replace(token, b"new"), self.workflow))
        for token in (b"windows-2025", b"assertions", b"name: Life"):
            self.assertNotEqual(expected, fingerprint(self.tree, self.workflow.replace(token, b"new")))
        with self.assertRaises(ValueError):
            fingerprint(self.tree, self.workflow.replace(b"if:", b"env:"))
        with self.assertRaises(ValueError):
            fingerprint(self.tree, self.workflow.replace(b"media-case-alias:", b"different:"))

    def test_linux_planning_is_not_a_windows_input(self):
        other = self.tree + b"100644 blob def\tscripts/ci-build-manifest.mjs\0"
        self.assertEqual(
            fingerprint(self.tree, self.workflow),
            fingerprint(other, self.workflow.replace(b"ubuntu", b"linux").replace(b"manual", b"pr")),
        )


if __name__ == "__main__":
    unittest.main()
