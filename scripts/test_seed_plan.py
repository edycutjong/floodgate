"""Offline checks for seed_storm.plan(): run with `python3 -I scripts/test_seed_plan.py` (in npm run ci)."""
import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("seed_storm", HERE / "seed_storm.py")
seed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seed)

MAPPINGS = {
    5: ["Login & SSO", "Billing", "Invoices & PDF export", "Integrations", "General question"],
    3: ["Get IT help", "Report a login problem", "Billing question"],
    2: ["Emailed request", "Technical support"],
}
failures = []
for fx in ("a", "b"):
    fixture = json.loads((HERE.parent / "fixtures" / f"storm-seed-{fx}.json").read_text())
    kinds = {r["rowId"]: r["kind"] for r in fixture["rows"]}
    p2 = fixture["phase2StartSec"]
    for n, types in MAPPINGS.items():
        for c in (1, 10):
            p = seed.plan(fixture, types, c)
            tag = f"seed {fx} types={n} c={c}"
            storm_type = p["mapping"]["login"]
            for t, peak in p["peaks"].items():
                if t != storm_type and peak >= seed.FALSE_STORM_CAP:
                    failures.append(f"{tag}: '{t}' peaks at {peak} >= {seed.FALSE_STORM_CAP}")
            bad_drops = [r for r in p["dropped"] if kinds[r] != "background"]
            if bad_drops:
                failures.append(f"{tag}: dropped non-background rows {bad_drops}")
            if len(p["preserved"]) != sum(1 for k in kinds.values() if k != "background"):
                failures.append(f"{tag}: preserved {len(p['preserved'])} rows")
            original = {r["rowId"]: r["offsetSec"] / c for r in fixture["rows"]}
            for r in p["rows"]:
                if r["offset"] < original[r["rowId"]] - 1e-9:
                    failures.append(f"{tag}: row {r['rowId']} moved earlier")
                if r["rowId"] in p["retimed"] and original[r["rowId"]] >= p2 / c and r["offset"] > (p2 + 2520) / c:
                    failures.append(f"{tag}: row {r['rowId']} retimed past the end of phase 2")
            print(f"{tag}: storm type '{storm_type}', dropped {len(p['dropped'])}, retimed {len(p['retimed'])}, peaks {p['peaks']}")
try:
    seed.plan({"rows": [], "phase2StartSec": 0}, ["Only one"], 1)
    failures.append("one request type was accepted")
except SystemExit:
    pass
print("FAIL:\n- " + "\n- ".join(failures) if failures else "PASS: seeder plan keeps every decoy, never moves a row earlier, no false storm")
raise SystemExit(1 if failures else 0)
