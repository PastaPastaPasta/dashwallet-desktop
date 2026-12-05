#!/usr/bin/env python3
"""The repository settings the release path relies on, compared with a reviewed baseline (#1929).

  python3 -I ci/github/settings-drift.py --repo OWNER/NAME --baseline ci/github/settings-baseline.json
      compare; with SETTINGS_ADMIN_BASELINE set (JSON), the admin-only settings too
      [--require-admin]   the admin-only settings must be checked (an admin read token and that baseline)
  python3 -I ci/github/settings-drift.py --repo OWNER/NAME --write ci/github/settings-baseline.json
      record the public settings as the new committed baseline (review the diff)
  python3 -I ci/github/settings-drift.py --repo OWNER/NAME --print-admin
      print the admin-only settings, for the owner to store as the SETTINGS_ADMIN_BASELINE secret

.github/workflows/settings-drift.yml runs the comparison every day. It reads the GitHub API through
`gh api` (GH_TOKEN), every page of every list.

The committed baseline holds only what anyone can read through the public API: the environments
(reviewers, branch and tag policies, admin bypass), the rulesets (without bypass actors) and main's
required checks. The admin-only settings (ruleset bypass actors, main's branch protection, Actions
settings, the OIDC subject template, immutable releases, deploy keys, webhooks, collaborators per role)
are compared with SETTINGS_ADMIN_BASELINE, a secret, and a difference there is reported by path only:
the logs are public. Nothing about secrets or variables is read. Exits 1 on any difference.

Standard library only.
"""

import argparse
import json
import os
import pathlib
import re
import subprocess
import sys
from typing import Any, Callable

UNREADABLE = "<unreadable>"
Get = Callable[[str], Any]


class Unreadable(Exception):
    pass


def gh_get(repo: str) -> Get:
    def get(path: str) -> Any:
        url = f"repos/{repo}{path}"
        r = subprocess.run(["gh", "api", "--paginate", "--slurp", "-H", "X-GitHub-Api-Version: 2022-11-28", url],
                           capture_output=True, text=True)
        if r.returncode == 0:
            return merge_pages(json.loads(r.stdout or "[]"))
        status = re.search(r"HTTP (\d{3})", r.stderr)
        if status and status[1] in ("401", "403", "404"):
            raise Unreadable(f"{url}: HTTP {status[1]}")
        raise RuntimeError(f"gh api {url} failed: {r.stderr.strip()}")
    return get


def merge_pages(pages: list) -> Any:
    """`gh api --paginate --slurp` gives a list of pages: one list, or one object whose lists are joined."""
    if not pages:
        return None
    if all(isinstance(p, list) for p in pages):
        return [item for p in pages for item in p]
    merged = dict(pages[0])
    for page in pages[1:]:
        for key, value in page.items():
            if isinstance(value, list) and isinstance(merged.get(key), list):
                merged[key] = merged[key] + value
    return merged


def readable(get: Get, path: str, shape: Callable[[Any], Any]) -> Any:
    try:
        return shape(get(path))
    except Unreadable:
        return UNREADABLE


def actor(a: dict) -> dict:
    return {"type": a.get("type"), "name": (a.get("reviewer") or {}).get("login")
            or (a.get("reviewer") or {}).get("slug")}


def environment(get: Get, env: dict) -> dict:
    name = env["name"]
    out: dict[str, Any] = {
        "can_admins_bypass": env.get("can_admins_bypass"),
        "deployment_branch_policy": env.get("deployment_branch_policy"),
        "required_reviewers": [],
        "prevent_self_review": None,
        "wait_timer": 0,
    }
    for rule in env.get("protection_rules", []):
        if rule.get("type") == "required_reviewers":
            out["required_reviewers"] = sorted((actor(a) for a in rule.get("reviewers", [])),
                                               key=lambda a: (a["type"] or "", a["name"] or ""))
            out["prevent_self_review"] = rule.get("prevent_self_review")
        elif rule.get("type") == "wait_timer":
            out["wait_timer"] = rule.get("wait_timer")
    if (env.get("deployment_branch_policy") or {}).get("custom_branch_policies"):
        out["branch_policies"] = readable(
            get, f"/environments/{name}/deployment-branch-policies?per_page=100",
            lambda b: sorted(({"name": p["name"], "type": p.get("type", "branch")}
                              for p in b.get("branch_policies", [])), key=lambda p: (p["type"], p["name"])))
    return out


def ruleset(body: dict) -> dict:
    return {
        "target": body.get("target"),
        "enforcement": body.get("enforcement"),
        "conditions": body.get("conditions"),
        "rules": sorted(({"type": r["type"], "parameters": r.get("parameters")} for r in body.get("rules", [])),
                        key=lambda r: json.dumps(r, sort_keys=True)),
    }


def bypass_actors(body: dict) -> Any:
    if body.get("bypass_actors") is None:
        return UNREADABLE
    return sorted(({"actor_id": a.get("actor_id"), "actor_type": a.get("actor_type"),
                    "bypass_mode": a.get("bypass_mode")} for a in body["bypass_actors"]),
                  key=lambda a: json.dumps(a, sort_keys=True))


def checks(required: Any) -> list:
    """Required checks by name and the GitHub App that must report them."""
    required = required or {}
    listed = required.get("checks") or [{"context": c, "app_id": None} for c in required.get("contexts", [])]
    return sorted(({"context": c["context"], "app_id": c.get("app_id")} for c in listed),
                  key=lambda c: (c["context"], c["app_id"] or 0))


def protection(b: dict) -> dict:
    enabled = lambda key: (b.get(key) or {}).get("enabled")
    reviews = b.get("required_pull_request_reviews")
    restrictions = b.get("restrictions")
    return {
        "required_status_checks": checks(b.get("required_status_checks")),
        "strict": (b.get("required_status_checks") or {}).get("strict"),
        "enforce_admins": enabled("enforce_admins"),
        "required_pull_request_reviews": None if reviews is None else {
            k: reviews.get(k) for k in ("dismiss_stale_reviews", "require_code_owner_reviews",
                                        "required_approving_review_count", "require_last_push_approval")},
        "required_signatures": enabled("required_signatures"),
        "allow_force_pushes": enabled("allow_force_pushes"),
        "allow_deletions": enabled("allow_deletions"),
        "restrictions": None if restrictions is None else {
            "users": sorted(u["login"] for u in restrictions.get("users", [])),
            "teams": sorted(t["slug"] for t in restrictions.get("teams", [])),
            "apps": sorted(a["slug"] for a in restrictions.get("apps", [])),
        },
    }


def snapshots(get: Get) -> tuple[dict, dict]:
    """(public settings, admin-only settings). Unreadable public settings raise Unreadable."""
    envs = get("/environments?per_page=100").get("environments", [])
    rulesets, bypass = {}, {}
    for r in get("/rulesets?per_page=100&includes_parents=true"):
        detail = get(f"/rulesets/{r['id']}")
        rulesets[r["name"]] = ruleset(detail)
        bypass[r["name"]] = bypass_actors(detail)
    main = get("/branches/main")
    public = {
        "environments": {e["name"]: environment(get, e) for e in envs},
        "rulesets": rulesets,
        "main": {
            "protected": main.get("protected"),
            "required_checks": checks((main.get("protection") or {}).get("required_status_checks")),
        },
    }
    actions = readable(get, "/actions/permissions", lambda b: {
        k: b.get(k) for k in ("enabled", "allowed_actions", "sha_pinning_required")})
    if isinstance(actions, dict) and actions.get("allowed_actions") == "selected":
        actions["selected"] = readable(get, "/actions/permissions/selected-actions", lambda b: {
            "github_owned_allowed": b.get("github_owned_allowed"),
            "verified_allowed": b.get("verified_allowed"),
            "patterns_allowed": sorted(b.get("patterns_allowed", []))})
    admin = {
        "ruleset_bypass_actors": bypass,
        "main_protection": readable(get, "/branches/main/protection", protection),
        "immutable_releases": readable(get, "/immutable-releases", lambda b: b.get("enabled")),
        "actions": actions,
        "workflow_permissions": readable(get, "/actions/permissions/workflow", lambda b: {
            k: b.get(k) for k in ("default_workflow_permissions", "can_approve_pull_request_reviews")}),
        "fork_pr_approval": readable(get, "/actions/permissions/fork-pr-contributor-approval",
                                     lambda b: b.get("approval_policy")),
        "oidc_subject": readable(get, "/actions/oidc/customization/sub", lambda b: {
            "use_default": b.get("use_default"), "include_claim_keys": b.get("include_claim_keys")}),
        "deploy_keys": readable(get, "/keys?per_page=100", lambda b: sorted(
            ({"id": k["id"], "read_only": k.get("read_only")} for k in b), key=lambda k: k["id"])),
        "webhooks": readable(get, "/hooks?per_page=100", lambda b: sorted(
            ({"id": h["id"], "active": h.get("active"), "events": sorted(h.get("events", []))} for h in b),
            key=lambda h: h["id"])),
        "collaborators_by_role": readable(get, "/collaborators?per_page=100", lambda b: {
            role: sum(1 for c in b if c.get("role_name") == role)
            for role in sorted({c.get("role_name") for c in b})}),
    }
    return public, admin


def unreadable_paths(node: Any, path: str = "") -> list[str]:
    if node == UNREADABLE:
        return [path or "/"]
    if isinstance(node, dict):
        return [p for k, v in node.items() for p in unreadable_paths(v, f"{path}/{k}")]
    return []


def compare(baseline: Any, live: Any, path: str = "", show: bool = True) -> list[str]:
    """The paths where `live` differs from `baseline`, with both values when `show`."""
    if isinstance(baseline, dict) and isinstance(live, dict):
        drift = []
        for key in sorted(set(baseline) | set(live)):
            sub = f"{path}/{key}"
            if key not in live:
                drift.append(f"{sub}: in the baseline, gone now")
            elif key not in baseline:
                drift.append(f"{sub}: new" + (f": {json.dumps(live[key], sort_keys=True)}" if show else ""))
            else:
                drift += compare(baseline[key], live[key], sub, show)
        return drift
    if baseline != live:
        return [f"{path}: " + (f"baseline {json.dumps(baseline, sort_keys=True)}, now "
                               f"{json.dumps(live, sort_keys=True)}" if show else "differs from the admin baseline")]
    return []


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument("--baseline", type=pathlib.Path)
    group.add_argument("--write", type=pathlib.Path)
    group.add_argument("--print-admin", action="store_true")
    ap.add_argument("--require-admin", action="store_true")
    ap.add_argument("--fixtures", type=pathlib.Path, help=argparse.SUPPRESS)
    args = ap.parse_args()

    if args.fixtures:
        answers = json.loads(args.fixtures.read_text())

        def get(path: str) -> Any:
            if path not in answers:
                raise Unreadable(f"{path}: HTTP 404")
            return answers[path]
    else:
        get = gh_get(args.repo)

    try:
        public, admin = snapshots(get)
    except Unreadable as e:
        print(f"::error::settings-drift: the environments, rulesets and main branch must be readable: {e}")
        return 1
    public_unreadable = unreadable_paths(public)
    if public_unreadable:
        print("::error::settings-drift: the public settings must be readable; not readable: "
              + ", ".join(public_unreadable))
        return 1
    unreadable = unreadable_paths(admin)
    if args.write:
        if args.require_admin and unreadable:
            print(f"::error::settings-drift: --require-admin: not readable: {', '.join(unreadable)}")
            return 1
        args.write.write_text(json.dumps(public, indent=2, sort_keys=True) + "\n")
        print(f"settings-drift: wrote {args.write}")
        return 0
    if args.print_admin:
        if unreadable:
            print("settings-drift: --print-admin needs a token that reads every setting (an admin's); not "
                  f"readable: {', '.join(unreadable)}", file=sys.stderr)
            return 1
        print(json.dumps(admin, sort_keys=True))
        return 0

    drift = compare(json.loads(args.baseline.read_text()), public)
    admin_baseline = os.environ.get("SETTINGS_ADMIN_BASELINE", "").strip()
    problems = []
    if not admin_baseline:
        problems.append("SETTINGS_ADMIN_BASELINE is not set: the admin-only settings are not checked")
    elif unreadable:
        problems.append(f"not readable with this token, not checked: {', '.join(unreadable)}")
    else:
        try:
            drift += compare(json.loads(admin_baseline), admin, "/admin", show=False)
        except json.JSONDecodeError:
            problems.append("SETTINGS_ADMIN_BASELINE is not JSON")
    level = "error" if args.require_admin else "warning"
    for p in problems:
        print(f"::{level}::settings-drift: {p}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(f"### Settings drift\n\n{len(drift)} difference(s) from the baselines.\n\n")
            f.write("".join(f"- {p}\n" for p in problems))
    for d in drift:
        print(f"::error::settings-drift: {d}")
    if drift or (problems and args.require_admin):
        print(f"settings-drift: the live settings of {args.repo} differ from the baselines. Either undo the "
              "change, or record it (--write for the committed baseline, --print-admin for the "
              "SETTINGS_ADMIN_BASELINE secret; docs/release/SIGNING.md).", file=sys.stderr)
        return 1
    print(f"settings-drift: {args.repo} matches {args.baseline}"
          + ("; the admin-only settings match too" if not problems else "; admin-only settings NOT checked"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
