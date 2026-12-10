"""Exercise the probe pin guard against an isolated copy of its inputs."""

from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest

ROOT = Path(__file__).resolve().parents[2]
PROBE = Path("tools/drive-disconnect-fee-probe")
WORKSPACE = Path("rust/Cargo.toml")
ENGINE_TEST = Path("rust/crates/dw-engine/src/platform/app_connect_tests.rs")
INPUTS = (WORKSPACE, ENGINE_TEST, PROBE / "Cargo.toml", PROBE / "check-pin.py", PROBE / "measured-fees.toml")


class CheckPinTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        for path in INPUTS:
            (self.root / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, self.root / path)

    def check(self):
        return subprocess.run(
            [sys.executable, "-I", self.root / PROBE / "check-pin.py"],
            capture_output=True, check=False, text=True,
        )

    def test_current_measurements_match(self):
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_repinning_both_manifests_requires_remeasurement(self):
        record = self.root / PROBE / "measured-fees.toml"
        revision = tomllib.loads(record.read_text(encoding="utf-8"))["platform_revision"]
        replacement = ("1" if revision.startswith("0") else "0") * 40
        for path in (self.root / WORKSPACE, self.root / PROBE / "Cargo.toml"):
            contents = path.read_text(encoding="utf-8")
            self.assertIn(revision, contents)
            path.write_text(contents.replace(revision, replacement), encoding="utf-8")
        result = self.check()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("Disconnect fees were measured at", result.stderr)

    def test_recorded_fee_pairs_must_match_the_engine_test(self):
        record = self.root / PROBE / "measured-fees.toml"
        contents, key, pairs = record.read_text(encoding="utf-8").partition("fee_pairs = [")
        changed_pairs, count = re.subn(r"\[([\d_]+),", lambda match: f"[{int(match[1]) + 1},", pairs, count=1)
        self.assertEqual(count, 1)
        record.write_text(contents + key + changed_pairs, encoding="utf-8")
        result = self.check()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("fee pairs in the engine test differ", result.stderr)


if __name__ == "__main__":
    unittest.main()
