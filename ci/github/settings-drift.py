#!/usr/bin/env python3
"""The repository settings the release path relies on, compared with a reviewed baseline (#1929).

  python3 -I ci/github/settings-drift.py --repo OWNER/NAME --baseline ci/github/settings-baseline.json
      [--require-admin]                 every setting must be readable (an admin read token is set)
  python3 -I ci/github/settings-drift.py --repo OWNER/NAME --write ci/github/settings-baseline.json
      record the live settings as the new baseline (run it as an admin, then review the diff)

.github/workflows/settings-drift.yml runs the comparison every day. It reads the GitHub API through
`gh api` (GH_TOKEN). It covers the `release` and `release-signing` environments (reviewers, branch and
tag policies, admin bypass, secret and variable names), every ruleset, main's branch protection, the
Actions settings, immutable releases and the collaborators. Values of secrets and variables are never
read, and their names only as a count and a SHA-256 (the logs and the baseline are public). With the workflow's own token, the admin-only settings answer 403 or 404: they are listed as not
checked, and fail the run only under --require-admin. Exits 1 on any difference.

Standard library only.
"""

import argparse
import hashlib
import json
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
        r = subprocess.run(["gh", "api", "-H", "X-GitHub-Api-Version: 2022-11-28", url],
                           capture_output=True, text=True)
        if r.returncode == 0:
            return json.loads(r.stdout or "null")
        status = re.search(r"HTTP (\d{3})", r.stderr)
        if status and status[1] in ("401", "403", "404"):
            raise Unreadable(f"{url}: HTTP {status[1]}")
        raise RuntimeError(f"gh api {url} failed: {r.stderr.strip()}")
    return get


def readable(get: Get, path: str, shape: Callable[[Any], Any]) -> Any:
    try:
        return shape(get(path))
    except Unreadable:
        return UNREADABLE


def names(key: str) -> Callable[[Any], Any]:
    """How many, and a digest of the sorted names: the logs and the baseline are public, the names not."""
    def shape(body: Any) -> dict:
        listed = sorted(item["name"] for item in body.get(key, []))
        return {"count": len(listed), "names_sha256": hashlib.sha256("\n".join(listed).encode()).hexdigest()}
    return shape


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
    out["secrets"] = readable(get, f"/environments/{name}/secrets?per_page=100", names("secrets"))
    out["variables"] = readable(get, f"/environments/{name}/variables?per_page=100", names("variables"))
    return out


def ruleset(body: dict) -> dict:
    return {
        "target": body.get("target"),
        "enforcement": body.get("enforcement"),
        "conditions": body.get("conditions"),
        "rules": sorted(({"type": r["type"], "parameters": r.get("parameters")} for r in body.get("rules", [])),
                        key=lambda r: json.dumps(r, sort_keys=True)),
        "bypass_actors": sorted(({"actor_id": a.get("actor_id"), "actor_type": a.get("actor_type"),
                                  "bypass_mode": a.get("bypass_mode")} for a in body["bypass_actors"]),
                                key=lambda a: json.dumps(a, sort_keys=True))
        if body.get("bypass_actors") is not None else UNREADABLE,
    }


def protection(b: dict) -> dict:
    enabled = lambda key: (b.get(key) or {}).get("enabled")
    reviews = b.get("required_pull_request_reviews")
    restrictions = b.get("restrictions")
    return {
        "required_status_checks": sorted((b.get("required_status_checks") or {}).get("contexts", [])),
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


def snapshot(get: Get) -> dict:
    envs = get("/environments?per_page=100").get("environments", [])
    rulesets = {}
    for r in get("/rulesets?per_page=100&includes_parents=true"):
        rulesets[r["name"]] = ruleset(get(f"/rulesets/{r['id']}"))
    main = get("/branches/main")
    actions = readable(get, "/actions/permissions", lambda b: {
        k: b.get(k) for k in ("enabled", "allowed_actions", "sha_pinning_required")})
    if isinstance(actions, dict) and actions.get("allowed_actions") == "selected":
        actions["selected"] = readable(get, "/actions/permissions/selected-actions", lambda b: {
            "github_owned_allowed": b.get("github_owned_allowed"),
            "verified_allowed": b.get("verified_allowed"),
            "patterns_allowed": sorted(b.get("patterns_allowed", []))})
    return {
        "environments": {e["name"]: environment(get, e) for e in envs},
        "rulesets": rulesets,
        "main": {
            "protected": main.get("protected"),
            "protection": readable(get, "/branches/main/protection", protection),
        },
        "immutable_releases": readable(get, "/immutable-releases", lambda b: b.get("enabled")),
        "actions": actions,
        "workflow_permissions": readable(get, "/actions/permissions/workflow", lambda b: {
            k: b.get(k) for k in ("default_workflow_permissions", "can_approve_pull_request_reviews")}),
        "fork_pr_approval": readable(get, "/actions/permissions/fork-pr-contributor-approval",
                                     lambda b: b.get("approval_policy")),
        "repository_secrets": readable(get, "/actions/secrets?per_page=100", names("secrets")),
        "repository_variables": readable(get, "/actions/variables?per_page=100", names("variables")),
        "collaborators": readable(get, "/collaborators?per_page=100", lambda b: sorted(
            ({"login": c["login"], "role": c.get("role_name")} for c in b), key=lambda c: c["login"])),
    }


def compare(baseline: Any, live: Any, path: str = "") -> tuple[list[str], list[str]]:
    """(differences, paths not checked)."""
    if live == UNREADABLE and baseline != UNREADABLE:
        return [], [path or "/"]
    if isinstance(baseline, dict) and isinstance(live, dict):
        drift, unchecked = [], []
        for key in sorted(set(baseline) | set(live)):
            sub = f"{path}/{key}"
            if key not in live:
                drift.append(f"{sub}: in the baseline, gone now")
            elif key not in baseline:
                drift.append(f"{sub}: new: {json.dumps(live[key], sort_keys=True)}")
            else:
                d, u = compare(baseline[key], live[key], sub)
                drift += d
                unchecked += u
        return drift, unchecked
    if baseline != live:
        return [f"{path}: baseline {json.dumps(baseline, sort_keys=True)}, now {json.dumps(live, sort_keys=True)}"], []
    return [], []


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument("--baseline", type=pathlib.Path)
    group.add_argument("--write", type=pathlib.Path)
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
        live = snapshot(get)
    except Unreadable as e:
        print(f"::error::settings-drift: the environments, rulesets and main branch must be readable: {e}")
        return 1
    if args.write:
        args.write.write_text(json.dumps(live, indent=2, sort_keys=True) + "\n")
        print(f"settings-drift: wrote {args.write}")
        return 0

    drift, unchecked = compare(json.loads(args.baseline.read_text()), live)
    for path in unchecked:
        print(f"::{'error' if args.require_admin else 'notice'}::settings-drift: not readable with this token, "
              f"not checked: {path}")
    for d in drift:
        print(f"::error::settings-drift: {d}")
    if drift or (unchecked and args.require_admin):
        print(f"settings-drift: the live settings of {args.repo} differ from {args.baseline}. Either undo the "
              "change, or record it with --write in a reviewed pull request (docs/release/SIGNING.md).",
              file=sys.stderr)
        return 1
    print(f"settings-drift: {args.repo} matches {args.baseline} ({len(unchecked)} admin-only paths not checked)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
