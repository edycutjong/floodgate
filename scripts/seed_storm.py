#!/usr/bin/env python3
"""Seed the decoy storm on a Jira Service Management site (dev site, bench and verify runs).

Same fixture as the offline sim (`fixtures/storm-seed-{a,b}.json`). Judges use the in-app seeder instead; this script is
for the builder's dev-site runs and one production-profile evidence run.

  python3 scripts/seed_storm.py --site your-site.atlassian.net --project SUP --dry-run       # live preflight, no writes
  python3 scripts/seed_storm.py --site x --project SUP --dry-run --types "Login,Billing"   # fully offline plan
  python3 scripts/seed_storm.py --site your-site.atlassian.net --project SUP --compression 10

Credentials: FORGE_EMAIL and FORGE_API_TOKEN from ~/.config/atlassian/forge.env (never in this repo).
Optional portal-check customers: PORTAL_ACME / PORTAL_BIRCH from ~/.config/atlassian/demo-portal.env.

Idempotent: customers and organizations are reused when they exist; every created request is written to the seed
ledger (evidence/seed-ledger-<project>.json) right after its create, so a re-run continues instead of duplicating. An
ambiguous create (timeout / 5xx) waits 180 s and searches before trying again; never a blind second POST.
Refuses to seed a project that already has `floodgate-demo` issues unless --force.
"""
from __future__ import annotations

import argparse
import base64
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEMO_LABEL = "floodgate-demo"
N_MIN = 12
FALSE_STORM_CAP = N_MIN // 2  # no non-storm type may reach 6 arrivals in any sliding W window
W_SEC = 900
ORGS = {"acme": ("Acme Freight", 26), "birchwood": ("Birchwood Dental", 18), "corvid": ("Corvid Labs", 12)}  # 56 customers
STORM_TYPE_RE = re.compile(r"login|access|sign.?in|sso", re.I)


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


class Jira:
    def __init__(self, site: str, email: str, token: str):
        self.base = f"https://{site}"
        self.auth = "Basic " + base64.b64encode(f"{email}:{token}".encode()).decode()

    def call(self, method: str, path: str, body: object | None = None, experimental: bool = False) -> tuple[int, object]:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header("Authorization", self.auth)
        req.add_header("Accept", "application/json")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        if experimental:
            req.add_header("X-ExperimentalApi", "opt-in")
        for attempt in range(6):
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    raw = r.read().decode() or "null"
                    return r.status, json.loads(raw)
            except urllib.error.HTTPError as e:
                if e.code in (429, 503) and attempt < 5:
                    time.sleep(float(e.headers.get("Retry-After") or 2 ** attempt))
                    continue
                raw = e.read().decode() or "null"
                try:
                    return e.code, json.loads(raw)
                except json.JSONDecodeError:
                    return e.code, raw
        return 0, None

    def ok(self, method: str, path: str, body: object | None = None, experimental: bool = False):
        status, out = self.call(method, path, body, experimental)
        if not 200 <= status < 300:
            raise RuntimeError(f"{method} {path} -> {status}: {str(out)[:300]}")
        return out


def jql_str(x: str) -> str:
    """Escape a value for a double-quoted JQL string."""
    return x.replace("\\", "\\\\").replace('"', '\\"')


def must(res: tuple[int, object], what: str) -> object:
    status, out = res
    if not 200 <= status < 300:
        raise SystemExit(f"could not {what}: {status} {str(out)[:200]} (the account needs permission to manage customers and organizations in this service project)")
    return out


def window_peak(times: list[float], w: float) -> int:
    times = sorted(times)
    best, j = 0, 0
    for i, t in enumerate(times):
        while times[j] <= t - w:
            j += 1
        best = max(best, i - j + 1)
    return best


def retime(rows: list[dict], w: float, phase2_start: float, retimed: list[int]) -> None:
    """Spread one type's phase-2 rows (decoys, misfiled members) so no sliding window of length w holds FALSE_STORM_CAP:
    each row moves no earlier than its fixture time and at least w after the row FALSE_STORM_CAP − 1 places before it.
    Rows only move later, so in-window decoys stay in the storm window."""
    late = sorted((r for r in rows if r["offset"] >= phase2_start), key=lambda r: (r["offset"], r["rowId"]))
    early = sorted(r["offset"] for r in rows if r["offset"] < phase2_start)
    placed: list[float] = list(early)
    for r in late:
        k = FALSE_STORM_CAP - 1
        t = r["offset"]
        if len(placed) >= k:
            t = max(t, placed[-k] + w + 0.001)
        if t != r["offset"]:
            r["offset"] = t
            retimed.append(r["rowId"])
        placed.append(t)


def plan(fixture: dict, type_names: list[str], compression: float) -> dict:
    """Map fixture services onto the site's request types and apply the false-storm cap. Pure: used by --dry-run."""
    if len(type_names) < 2:
        raise SystemExit("Floodgate's demo needs at least two request types in this project")
    storm_idx = next((i for i, n in enumerate(type_names) if STORM_TYPE_RE.search(n)), 0)
    others = [n for i, n in enumerate(type_names) if i != storm_idx]
    order = ["billing", "invoices", "integrations", "general"]
    mapping = {"login": type_names[storm_idx]}
    for i, svc in enumerate(order):
        mapping[svc] = others[min(i, len(others) - 1)]
    w = W_SEC / compression
    rows = [dict(r, offset=r["offsetSec"] / compression, type=mapping[r["service"]]) for r in fixture["rows"]]
    dropped: list[int] = []
    retimed: list[int] = []
    for t in sorted(set(mapping.values()) - {mapping["login"]}):
        while True:
            mine = [r for r in rows if r["type"] == t and r["rowId"] not in dropped]
            if window_peak([r["offset"] for r in mine], w) < FALSE_STORM_CAP:
                break
            # drop the background row in the densest window; never a decoy or misfiled member
            bg = [r for r in mine if r["kind"] == "background"]
            if not bg:
                retime(mine, w, fixture["phase2StartSec"] / compression, retimed)
                break
            dens = lambda r: sum(1 for x in mine if abs(x["offset"] - r["offset"]) < w)  # noqa: E731
            dropped.append(max(bg, key=lambda r: (dens(r), -r["rowId"]))["rowId"])
    seeded = [r for r in rows if r["rowId"] not in dropped]
    return {
        "mapping": mapping,
        "windowSec": w,
        "seeded": [r["rowId"] for r in seeded],
        "dropped": dropped,
        "retimed": retimed,
        "preserved": [r["rowId"] for r in seeded if r["kind"] != "background"],
        "peaks": {t: window_peak([r["offset"] for r in seeded if r["type"] == t], w) for t in set(mapping.values())},
        "durationSec": max(r["offset"] for r in seeded),
        "rows": seeded,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--site", required=True)
    ap.add_argument("--project", required=True)
    ap.add_argument("--fixture", choices=["a", "b"], default="a")
    ap.add_argument("--compression", type=float, default=1.0, help="1 = production profile (42 min phase 2); 10 = judge profile")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--types", help="dry-run only: comma list of request type names to plan against")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args()

    fixture = json.loads((ROOT / "fixtures" / f"storm-seed-{a.fixture}.json").read_text())

    if a.dry_run and a.types:
        p = plan(fixture, [t.strip() for t in a.types.split(",")], a.compression)
        print(json.dumps({k: v for k, v in p.items() if k != "rows"}, indent=1))
        print(f"would create {len(ORGS)} organizations, {sum(n for _, n in ORGS.values())} customers, "
              f"1 internal 'earlier SSO problem' issue, {len(p['seeded'])} requests over {p['durationSec']:.0f} s")
        return 0

    env = load_env(Path.home() / ".config" / "atlassian" / "forge.env")
    if not env.get("FORGE_EMAIL") or not env.get("FORGE_API_TOKEN"):
        print("~/.config/atlassian/forge.env missing FORGE_EMAIL / FORGE_API_TOKEN (create an Atlassian API token first)", file=sys.stderr)
        return 2
    portal = load_env(Path.home() / ".config" / "atlassian" / "demo-portal.env")
    j = Jira(a.site, env["FORGE_EMAIL"], env["FORGE_API_TOKEN"])

    # ---- preflight (no writes)
    desks = j.ok("GET", "/rest/servicedeskapi/servicedesk?limit=100")["values"]
    desk = next((d for d in desks if d["projectKey"] == a.project), None)
    if not desk:
        raise SystemExit(f"{a.project} is not a service project on {a.site}")
    sd = desk["id"]
    rts = j.ok("GET", f"/rest/servicedeskapi/servicedesk/{sd}/requesttype?limit=100")["values"]
    usable = []
    for rt in rts:
        fields = j.ok("GET", f"/rest/servicedeskapi/servicedesk/{sd}/requesttype/{rt['id']}/field")["requestTypeFields"]
        req = [f for f in fields if f.get("required") and f["fieldId"] not in ("summary", "description")]
        fill = {}
        for f in req:
            vv = f.get("validValues") or []
            if not vv:
                break
            fill[f["fieldId"]] = {"id": vv[0]["value"]}
        else:
            usable.append((rt, fill, any(f["fieldId"] == "labels" for f in fields)))
    p = plan(fixture, [rt["name"] for rt, _, _ in usable], a.compression)
    by_name = {rt["name"]: (rt, fill, has_labels) for rt, fill, has_labels in usable}
    print("mapping:", json.dumps(p["mapping"]), "| dropped background rows:", len(p["dropped"]),
          "| retimed:", len(p["retimed"]), "| peaks:", p["peaks"])
    if a.dry_run:  # live preflight only: no writes
        print(f"dry run: would seed {len(p['seeded'])} requests over {p['durationSec']:.0f} s; nothing was written")
        return 0

    existing = j.ok("POST", "/rest/api/3/search/jql", {"jql": f'project = "{jql_str(a.project)}" AND labels = {DEMO_LABEL}', "maxResults": 1, "fields": ["key"]})
    ledger_path = ROOT / "evidence" / f"seed-ledger-{a.project}.json"
    ledger = json.loads(ledger_path.read_text()) if ledger_path.exists() else {"rows": {}, "fixture": a.fixture, "compression": a.compression}
    if (ledger.get("fixture"), ledger.get("compression")) != (a.fixture, a.compression):
        raise SystemExit(f"{ledger_path.name} belongs to fixture {ledger.get('fixture')} at compression {ledger.get('compression')}; "
                         "finish that run with the same flags or move the ledger away")

    def save() -> None:
        ledger_path.write_text(json.dumps(ledger, indent=1))
    resumable = bool(ledger["rows"] or ledger.get("probe") or ledger.get("earlier"))
    if existing.get("issues") and not resumable and not a.force:
        raise SystemExit(f"{a.project} already has {DEMO_LABEL} issues; use --force to seed again")
    project = j.ok("GET", f"/rest/api/3/project/{a.project}")

    # ---- organizations + customers (reused when present)
    orgs = {o["name"]: o["id"] for o in j.ok("GET", "/rest/servicedeskapi/organization?limit=100")["values"]}
    customers: dict[str, list[str]] = {}
    for oid, (name, n) in ORGS.items():
        org_id = orgs.get(name) or j.ok("POST", "/rest/servicedeskapi/organization", {"name": name})["id"]
        must(j.call("POST", f"/rest/servicedeskapi/servicedesk/{sd}/organization", {"organizationId": int(org_id)}), f"add {name} to the service desk")
        accts = []
        for i in range(n):
            email = f"fg-{oid}-{i + 1}@example.com"
            if i == 0 and oid == "acme" and portal.get("PORTAL_ACME"):
                email = portal["PORTAL_ACME"]
            if i == 0 and oid == "birchwood" and portal.get("PORTAL_BIRCH"):
                email = portal["PORTAL_BIRCH"]
            status, out = j.call("POST", "/rest/servicedeskapi/customer", {"email": email, "displayName": f"{name} user {i + 1}"}, experimental=True)
            if 200 <= status < 300:
                accts.append(out["accountId"])
            else:
                found = j.ok("GET", f"/rest/api/3/user/search?query={urllib.parse.quote(email)}")
                if not found:
                    raise SystemExit(f"could not create or find customer {email}: {status} {str(out)[:200]}")
                accts.append(found[0]["accountId"])
        must(j.call("POST", f"/rest/servicedeskapi/organization/{org_id}/user", {"accountIds": accts}), f"add customers to {name}")
        must(j.call("POST", f"/rest/servicedeskapi/servicedesk/{sd}/customer", {"accountIds": accts}), "add customers to the service desk")
        customers[oid] = accts

    def raise_row(row: dict, on_behalf: str) -> str:
        rt, fill, has_labels = by_name[row["type"]]
        values = {"summary": row["summary"], "description": row["description"], **fill}
        tag = f"fgseed-{a.fixture}-{row['rowId']}"
        if has_labels:
            values["labels"] = [DEMO_LABEL, tag]
        body = {"serviceDeskId": sd, "requestTypeId": rt["id"], "requestFieldValues": values, "raiseOnBehalfOf": on_behalf}
        status, out = j.call("POST", "/rest/servicedeskapi/request", body)
        if status in (0, 500, 502, 504):  # ambiguous: maybe committed
            time.sleep(180)
            hit = j.ok("POST", "/rest/api/3/search/jql", {
                "jql": f'project = "{jql_str(a.project)}" AND reporter = "{jql_str(on_behalf)}" AND created >= -15m '
                       f'AND summary ~ "\\"{jql_str(row["summary"][:60])}\\""',
                "maxResults": 1, "fields": ["key"]})
            if hit.get("issues"):
                return hit["issues"][0]["key"]
            status, out = j.call("POST", "/rest/servicedeskapi/request", body)
        if not 200 <= status < 300:
            raise RuntimeError(f"raise row {row['rowId']}: {status} {str(out)[:300]}")
        key = out["issueKey"]
        if not has_labels:
            j.ok("PUT", f"/rest/api/3/issue/{key}", {"update": {"labels": [{"add": DEMO_LABEL}, {"add": tag}]}})
        return key

    # ---- identity probe: the reporter must be the customer, never the admin
    probe_acct = customers["corvid"][-1]
    probe_key = ledger.get("probe") or raise_row(
        {"rowId": "probe", "type": p["mapping"]["general"], "summary": "Floodgate identity probe", "description": "Seeder check. Safe to delete."}, probe_acct)
    rep = j.ok("GET", f"/rest/servicedeskapi/request/{probe_key}")["reporter"]["accountId"]
    if rep != probe_acct:
        raise SystemExit("Floodgate's demo needs permission to raise requests for customers on this site")
    ledger["probe"] = probe_key
    save()

    # ---- the "earlier SSO problem" internal issue (for the already-linked decoys)
    if "earlier" not in ledger:
        types = j.ok("GET", f"/rest/api/3/issuetype/project?projectId={project['id']}")
        it = next((t for n in ("Problem", "Incident", "Task") for t in types if t["name"] == n and not t.get("subtask")), None)
        if not it:
            raise SystemExit("no internal issue type (Problem, Incident or Task) for the parent")
        ledger["earlier"] = j.ok("POST", "/rest/api/3/issue", {"fields": {
            "project": {"id": project["id"]}, "issuetype": {"id": it["id"]}, "summary": "Earlier SSO problem (demo)",
            "labels": [DEMO_LABEL]}})["key"]
        save()

    def post_steps(row: dict, key: str) -> None:
        """Make an already-linked / already-resolved decoy what the fixture says it is. Idempotent, so a resumed run can
        replay it; a decoy left open and unlinked would pass the gate and become a false-fold hazard."""
        if row["linked"]:
            links = j.ok("GET", f"/rest/api/3/issue/{key}?fields=issuelinks")["fields"].get("issuelinks") or []
            if not any((l.get("outwardIssue") or {}).get("key") == ledger["earlier"] for l in links):
                j.ok("POST", "/rest/api/3/issueLink", {"type": {"name": "Problem/Incident"}, "outwardIssue": {"key": ledger["earlier"]}, "inwardIssue": {"key": key}})
        if row["status"] == "done":
            cat = j.ok("GET", f"/rest/api/3/issue/{key}?fields=status")["fields"]["status"]["statusCategory"]["key"]
            if cat != "done":
                ts = j.ok("GET", f"/rest/api/3/issue/{key}/transitions?expand=transitions.fields")["transitions"]
                done = next((t for t in ts if t["to"]["statusCategory"]["key"] == "done"), None)
                if not done:
                    raise SystemExit(f"{key}: no transition to Done for the already-resolved decoy")
                fields = {"resolution": {"name": "Done"}} if "resolution" in (done.get("fields") or {}) else None
                j.ok("POST", f"/rest/api/3/issue/{key}/transitions", {"transition": {"id": done["id"]}, **({"fields": fields} if fields else {})})

    # ---- arrivals on the fixture schedule
    rr = {k: 0 for k in customers}
    if "t_start" not in ledger:  # a resumed run keeps the original clock, so the storm keeps its shape
        ledger["t_start"] = time.time()
        save()
    t_start = ledger["t_start"]
    created = ledger["rows"]
    for row in p["rows"]:
        rid = str(row["rowId"])
        if rid in created:
            if not created[rid].get("post_done"):  # resumed after a crash between create and post-steps
                post_steps(row, created[rid]["key"])
                created[rid]["post_done"] = True
                save()
            continue
        wait = row["offset"] - (time.time() - t_start)
        if wait > 0:
            time.sleep(wait)
        accts = customers[row["orgId"]]
        acct = accts[rr[row["orgId"]] % len(accts)]
        rr[row["orgId"]] += 1
        key = raise_row(row, acct)
        created[rid] = {"key": key, "kind": row["kind"], "truth": row["truth"], "type": row["type"], "org": row["orgId"], "post_done": False}
        save()
        post_steps(row, key)
        created[rid]["post_done"] = True
        save()
    manifest = {"project": a.project, "fixture": a.fixture, "compression": a.compression, "mapping": p["mapping"],
                "seeded": len(created), "dropped": p["dropped"], "preserved": len(p["preserved"]), "startedAt": t_start}
    (ROOT / "evidence" / f"seed-manifest-{a.project}-{time.strftime('%Y%m%d-%H%M')}.json").write_text(json.dumps(manifest, indent=1))
    print(f"seeded {len(created)} requests in {time.time() - t_start:.0f} s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
