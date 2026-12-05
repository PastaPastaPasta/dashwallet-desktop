#!/usr/bin/env bash
# Tests ci/github/settings-drift.py against canned API answers: a match, each kind of drift, settings the
# token cannot read, and --require-admin.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
drift=$here/settings-drift.py
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail=0

# The full answers, as an admin reads them.
cat > "$work/admin.json" <<'EOF'
{
  "/environments?per_page=100": {"environments": [
    {"name": "release-signing", "can_admins_bypass": false,
     "deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true},
     "protection_rules": [
       {"type": "required_reviewers", "prevent_self_review": true,
        "reviewers": [{"type": "User", "reviewer": {"login": "owner"}}]},
       {"type": "branch_policy"}]}]},
  "/environments/release-signing/deployment-branch-policies?per_page=100":
    {"branch_policies": [{"name": "v*", "type": "tag"}]},
  "/environments/release-signing/secrets?per_page=100": {"secrets": [{"name": "B"}, {"name": "A"}]},
  "/environments/release-signing/variables?per_page=100": {"variables": []},
  "/rulesets?per_page=100&includes_parents=true": [{"id": 7, "name": "tags"}],
  "/rulesets/7": {"target": "tag", "enforcement": "active",
    "conditions": {"ref_name": {"include": ["~ALL"], "exclude": []}},
    "rules": [{"type": "update"}, {"type": "deletion"}],
    "bypass_actors": []},
  "/branches/main": {"protected": true},
  "/branches/main/protection": {
    "required_status_checks": {"strict": false, "contexts": ["b", "a"]},
    "enforce_admins": {"enabled": true},
    "required_pull_request_reviews": {"require_code_owner_reviews": true, "required_approving_review_count": 1,
                                      "dismiss_stale_reviews": true, "require_last_push_approval": true},
    "required_signatures": {"enabled": false},
    "allow_force_pushes": {"enabled": false},
    "allow_deletions": {"enabled": false}},
  "/immutable-releases": {"enabled": true, "enforced_by_owner": false},
  "/actions/permissions": {"enabled": true, "allowed_actions": "selected", "sha_pinning_required": true},
  "/actions/permissions/selected-actions": {"github_owned_allowed": true, "verified_allowed": false,
                                             "patterns_allowed": ["pnpm/action-setup@*"]},
  "/actions/permissions/workflow": {"default_workflow_permissions": "read", "can_approve_pull_request_reviews": false},
  "/actions/permissions/fork-pr-contributor-approval": {"approval_policy": "all_external_contributors"},
  "/actions/secrets?per_page=100": {"secrets": []},
  "/actions/variables?per_page=100": {"variables": []},
  "/collaborators?per_page=100": [{"login": "owner", "role_name": "admin"}]
}
EOF

run() { python3 -I "$drift" --repo o/r --fixtures "$@"; }
check() { # check <name> <pass|fail> <grep pattern or -> <args...>
  local name=$1 want=$2 pattern=$3
  shift 3
  if run "$@" > "$work/out" 2>&1; then got=pass; else got=fail; fi
  if [[ $got != "$want" ]] || { [[ $pattern != - ]] && ! grep -qE -- "$pattern" "$work/out"; }; then
    echo "FAIL: $name: expected $want${pattern:+ matching $pattern}, got $got"; cat "$work/out"; fail=1
  else
    echo "ok: $name"
  fi
}
# variant <name> <python expression editing `a`, the answers>
variant() {
  python3 -I -c 'import json, sys
a = json.load(open(sys.argv[1]))
exec(sys.argv[2])
json.dump(a, open(sys.argv[3], "w"))' "$work/admin.json" "$2" "$work/$1.json"
}

run "$work/admin.json" --write "$work/baseline.json" > /dev/null
if ! grep -q '"names_sha256"' "$work/baseline.json" || grep -q '"A"' "$work/baseline.json"; then
  echo "FAIL: the baseline lists secret names"; fail=1
fi
check "the same settings" pass "matches" "$work/admin.json" --baseline "$work/baseline.json" --require-admin

variant reviewer 'a["/environments?per_page=100"]["environments"][0]["protection_rules"] = [{"type": "branch_policy"}]'
check "a required reviewer removed" fail "required_reviewers" "$work/reviewer.json" --baseline "$work/baseline.json"
variant bypass 'a["/environments?per_page=100"]["environments"][0]["can_admins_bypass"] = True'
check "admin bypass turned on" fail "can_admins_bypass" "$work/bypass.json" --baseline "$work/baseline.json"
variant policy 'a["/environments/release-signing/deployment-branch-policies?per_page=100"]["branch_policies"].append({"name": "main", "type": "branch"})'
check "a branch allowed to deploy" fail "branch_policies" "$work/policy.json" --baseline "$work/baseline.json"
variant secret 'a["/environments/release-signing/secrets?per_page=100"]["secrets"].append({"name": "C"})'
check "a secret added" fail "secrets" "$work/secret.json" --baseline "$work/baseline.json"
variant newenv 'a["/environments?per_page=100"]["environments"].append({"name": "x", "protection_rules": []})'
check "a new environment" fail "/environments/x: new" "$work/newenv.json" --baseline "$work/baseline.json"
variant rules 'a["/rulesets/7"]["rules"] = [{"type": "deletion"}]'
check "a ruleset rule removed" fail "rulesets/tags/rules" "$work/rules.json" --baseline "$work/baseline.json"
variant actor 'a["/rulesets/7"]["bypass_actors"] = [{"actor_id": 5, "actor_type": "Team", "bypass_mode": "always"}]'
check "a bypass actor added" fail "bypass_actors" "$work/actor.json" --baseline "$work/baseline.json"
variant gone 'a["/rulesets?per_page=100&includes_parents=true"] = []'
check "a ruleset deleted" fail "rulesets/tags: in the baseline, gone now" "$work/gone.json" --baseline "$work/baseline.json"
variant immutable 'a["/immutable-releases"]["enabled"] = False'
check "immutable releases off" fail "immutable_releases" "$work/immutable.json" --baseline "$work/baseline.json"
variant pinning 'a["/actions/permissions"]["sha_pinning_required"] = False'
check "SHA pinning off" fail "sha_pinning_required" "$work/pinning.json" --baseline "$work/baseline.json"
variant codeowners 'a["/branches/main/protection"]["required_pull_request_reviews"]["require_code_owner_reviews"] = False'
check "code-owner review off" fail "require_code_owner_reviews" "$work/codeowners.json" --baseline "$work/baseline.json"
variant collab 'a["/collaborators?per_page=100"].append({"login": "x", "role_name": "write"})'
check "a collaborator added" fail "collaborators" "$work/collab.json" --baseline "$work/baseline.json"

# The workflow's own token: the admin-only answers are 404 and rulesets say no bypass actors (null).
variant token 'for k in [k for k in a if "secrets" in k or "variables" in k or k.startswith("/actions/") or k in ("/immutable-releases", "/branches/main/protection", "/collaborators?per_page=100")]: del a[k]
a["/rulesets/7"]["bypass_actors"] = None'
check "admin-only settings are not checked" pass "not checked: /immutable_releases" "$work/token.json" --baseline "$work/baseline.json"
check "... and fail under --require-admin" fail "::error::.*not checked" "$work/token.json" --baseline "$work/baseline.json" --require-admin
variant tokendrift "$(cat <<'PY'
for k in [k for k in a if "secrets" in k or "variables" in k or k.startswith("/actions/") or k in ("/immutable-releases", "/branches/main/protection", "/collaborators?per_page=100")]: del a[k]
del a["/rulesets/7"]["bypass_actors"]
a["/environments?per_page=100"]["environments"][0]["protection_rules"] = [{"type": "branch_policy"}]
PY
)"
check "drift in what the token reads still fails" fail "required_reviewers" "$work/tokendrift.json" --baseline "$work/baseline.json"
variant public 'del a["/rulesets/7"]'
check "an unreadable ruleset fails" fail "must be readable" "$work/public.json" --baseline "$work/baseline.json"

# The committed baseline is one this script wrote.
if python3 -I -c 'import json, sys
b = json.load(open(sys.argv[1]))
assert set(b) == {"environments", "rulesets", "main", "immutable_releases", "actions", "workflow_permissions",
                  "fork_pr_approval", "repository_secrets", "repository_variables", "collaborators"}, sorted(b)
assert {"release", "release-signing"} <= set(b["environments"]), sorted(b["environments"])' \
  "$here/settings-baseline.json"; then
  echo "ok: the committed baseline"
else
  echo "FAIL: the committed baseline"; fail=1
fi

exit "$fail"
