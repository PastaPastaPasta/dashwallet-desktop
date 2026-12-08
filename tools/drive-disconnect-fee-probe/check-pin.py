"""Keep the Drive fee probe on the platform revision shipped by the wallet."""

from pathlib import Path
import sys
import tomllib

probe = Path(__file__).resolve().parent
workspace = probe.parents[1] / "rust" / "Cargo.toml"
workspace_deps = tomllib.loads(workspace.read_text(encoding="utf-8"))["workspace"]["dependencies"]
probe_deps = tomllib.loads((probe / "Cargo.toml").read_text(encoding="utf-8"))["dependencies"]

for name in ("drive", "dpp"):
    for field in ("git", "rev"):
        expected = workspace_deps[name].get(field)
        if not expected or probe_deps[name].get(field) != expected:
            sys.exit(
                f"{name}.{field} differs between the workspace and the Drive fee probe. "
                "Align the pins, re-run tools/drive-disconnect-fee-probe, and update the measured charges."
            )
