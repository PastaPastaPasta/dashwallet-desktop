"""Check the Drive probe pin and the recorded measurements used by the wallet."""

from pathlib import Path
import re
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

measurements = tomllib.loads((probe / "measured-fees.toml").read_text(encoding="utf-8"))
revision = measurements["platform_revision"]
if any(workspace_deps[name]["rev"] != revision for name in ("drive", "dpp")):
    sys.exit(
        f"Disconnect fees were measured at {revision}, which differs from the workspace Platform pin. "
        "Re-run tools/drive-disconnect-fee-probe and refresh the measurement record and engine fee pairs."
    )

engine_test = workspace.parent / "crates/dw-engine/src/platform/app_connect_tests.rs"
function = engine_test.read_text(encoding="utf-8").partition(
    "fn disconnect_fee_bound_covers_drives_metered_disable_charge()"
)[2].partition("#[test]")[0]
case_table = function.partition("let cases = [")[2].partition("    ];")[0]
engine_pairs = [
    [int(processing), int(storage)]
    for processing, storage in re.findall(r"\(([\d_]+),\s*([\d_]+)\)", case_table)
]
recorded_pairs = [pair for case in measurements["fee_pairs"] for pair in case]
if not engine_pairs or engine_pairs != recorded_pairs:
    sys.exit("Disconnect fee pairs in the engine test differ from measured-fees.toml.")
