#!/usr/bin/env bash
# Tests ci/github/settings-drift.py against canned API answers: a match, each kind of drift, settings the
# token cannot read, --require-admin, --write, and joining pages.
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
  "/rulesets?per_page=100&includes_parents=true": [{"id": 7, "name": "tags"}],
  "/rulesets/7": {"target": "tag", "enforcement": "active",
    "conditions": {"ref_name": {"include": ["~ALL"], "exclude": []}},
    "rules": [{"type": "update"}, {"type": "deletion"}],
    "bypass_actors": []},
  "/branches/main": {"protected": true, "protection": {"enabled": true, "required_status_checks": {
    "contexts": ["b", "a"], "checks": [{"context": "b", "app_id": 15368}, {"context": "a", "app_id": 15368}]}}},
  "/branches/main/protection": {
    "required_status_checks": {"strict": false, "contexts": ["b", "a"],
      "checks": [{"context": "b", "app_id": 15368}, {"context": "a", "app_id": 15368}]},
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
  "/actions/oidc/customization/sub": {"use_default": true},
  "/keys?per_page=100": [],
  "/hooks?per_page=100": [],
  "/collaborators?per_page=100": [{"login": "owner", "role_name": "admin"}]
}
EOF
admin_only='"/branches/main/protection", "/immutable-releases", "/keys?per_page=100", "/hooks?per_page=100", "/collaborators?per_page=100"'

run() { python3 -I "$drift" --repo o/r --fixtures "$@"; }
check() { # check <name> <pass|fail> <extended regex the output must match> <args...>
  local name=$1 want=$2 pattern=$3
  shift 3
  if run "$@" > "$work/out" 2>&1; then got=pass; else got=fail; fi
  if [[ $got != "$want" ]] || ! grep -qE -- "$pattern" "$work/out"; then
    echo "FAIL: $name: expected $want matching $pattern, got $got"; cat "$work/out"; fail=1
  else
    echo "ok: $name"
  fi
}
# variant <name> <python editing `a`, the answers; admin_only lists the admin-only paths>
variant() {
  python3 -I - "$work/admin.json" "$2" "$work/$1.json" <<PY
import json, sys
a = json.load(open(sys.argv[1]))
admin_only = [k for k in a if k.startswith("/actions/") or k in ($admin_only)]
exec(sys.argv[2])
json.dump(a, open(sys.argv[3], "w"))
PY
}

run "$work/admin.json" --write "$work/baseline.json" > /dev/null
check "without the admin baseline, a warning" pass "::warning::.*SETTINGS_ADMIN_BASELINE is not set" \
  "$work/admin.json" --baseline "$work/baseline.json"
check "... and an error under --require-admin" fail "::error::.*SETTINGS_ADMIN_BASELINE is not set" \
  "$work/admin.json" --baseline "$work/baseline.json" --require-admin
SETTINGS_ADMIN_BASELINE=$(run "$work/admin.json" --print-admin)
export SETTINGS_ADMIN_BASELINE
check "the same settings" pass "admin-only settings match too" "$work/admin.json" --baseline "$work/baseline.json" \
  --require-admin
if python3 -I - "$work/baseline.json" <<'PY'
import json, sys
b = json.load(open(sys.argv[1]))
assert set(b) == {"environments", "rulesets", "main"} and set(b["main"]) == {"protected", "required_checks"}, b
assert all("bypass_actors" not in r for r in b["rulesets"].values()), b
PY
then echo "ok: the committed baseline holds public settings only"; else echo "FAIL: public baseline"; fail=1; fi

variant reviewer 'a["/environments?per_page=100"]["environments"][0]["protection_rules"] = [{"type": "branch_policy"}]'
check "a required reviewer removed" fail "required_reviewers" "$work/reviewer.json" --baseline "$work/baseline.json"
variant bypass 'a["/environments?per_page=100"]["environments"][0]["can_admins_bypass"] = True'
check "admin bypass turned on" fail "can_admins_bypass" "$work/bypass.json" --baseline "$work/baseline.json"
variant policy 'a["/environments/release-signing/deployment-branch-policies?per_page=100"]["branch_policies"].append({"name": "main", "type": "branch"})'
check "a branch allowed to deploy" fail "branch_policies" "$work/policy.json" --baseline "$work/baseline.json"
variant newenv 'a["/environments?per_page=100"]["environments"].append({"name": "x", "protection_rules": []})'
check "a new environment" fail "/environments/x: new" "$work/newenv.json" --baseline "$work/baseline.json"
variant rules 'a["/rulesets/7"]["rules"] = [{"type": "deletion"}]'
check "a ruleset rule removed" fail "rulesets/tags/rules" "$work/rules.json" --baseline "$work/baseline.json"
variant actor 'a["/rulesets/7"]["bypass_actors"] = [{"actor_id": 5, "actor_type": "Team", "bypass_mode": "always"}]'
check "a bypass actor added" fail "bypass_actors" "$work/actor.json" --baseline "$work/baseline.json"
variant gone 'a["/rulesets?per_page=100&includes_parents=true"] = []'
check "a ruleset deleted" fail "rulesets/tags: in the baseline, gone now" "$work/gone.json" --baseline "$work/baseline.json"
variant immutable 'a["/immutable-releases"]["enabled"] = False'
check "immutable releases off" fail "/admin/immutable_releases: differs from the admin baseline" \
  "$work/immutable.json" --baseline "$work/baseline.json"
if grep -qE 'immutable_releases.*(true|false)' "$work/out"; then
  echo "FAIL: an admin-only difference printed its values"; fail=1
fi
variant pinning 'a["/actions/permissions"]["sha_pinning_required"] = False'
check "SHA pinning off" fail "sha_pinning_required" "$work/pinning.json" --baseline "$work/baseline.json"
variant codeowners 'a["/branches/main/protection"]["required_pull_request_reviews"]["require_code_owner_reviews"] = False'
check "code-owner review off" fail "require_code_owner_reviews" "$work/codeowners.json" --baseline "$work/baseline.json"
variant collab 'a["/collaborators?per_page=100"].append({"login": "x", "role_name": "write"})'
check "a collaborator added" fail "collaborators_by_role" "$work/collab.json" --baseline "$work/baseline.json"
variant key 'a["/keys?per_page=100"].append({"id": 9, "read_only": False, "title": "x"})'
check "a deploy key added" fail "deploy_keys" "$work/key.json" --baseline "$work/baseline.json"
variant hook 'a["/hooks?per_page=100"].append({"id": 3, "active": True, "events": ["push"], "config": {"url": "https://x"}})'
check "a webhook added" fail "webhooks" "$work/hook.json" --baseline "$work/baseline.json"
variant oidc 'a["/actions/oidc/customization/sub"] = {"use_default": False, "include_claim_keys": ["repo"]}'
check "the OIDC subject changed" fail "oidc_subject" "$work/oidc.json" --baseline "$work/baseline.json"

# The workflow's own token: the admin-only answers are 404 and rulesets say no bypass actors (null).
variant token 'for k in admin_only: del a[k]
a["/rulesets/7"]["bypass_actors"] = None'
check "admin-only settings are not checked, with a warning" pass "::warning::.*not checked:.*/immutable_releases" \
  "$work/token.json" --baseline "$work/baseline.json"
check "... and fail under --require-admin" fail "::error::.*not checked" "$work/token.json" \
  --baseline "$work/baseline.json" --require-admin
check "--print-admin refuses what it cannot read" fail "needs a token that reads every setting" "$work/token.json" \
  --print-admin
check "--write records the public settings with the workflow's token" pass "wrote" "$work/token.json" \
  --write "$work/public.json"
cmp -s "$work/public.json" "$work/baseline.json" || { echo "FAIL: the public baseline depends on the token"; fail=1; }
variant tokendrift 'for k in admin_only: del a[k]
a["/rulesets/7"]["bypass_actors"] = None
a["/environments?per_page=100"]["environments"][0]["protection_rules"] = [{"type": "branch_policy"}]'
check "drift in what the token reads still fails" fail "required_reviewers" "$work/tokendrift.json" \
  --baseline "$work/baseline.json"
variant tokenchecks 'for k in admin_only: del a[k]
a["/rulesets/7"]["bypass_actors"] = None
a["/branches/main"]["protection"]["required_status_checks"]["checks"][0]["app_id"] = 1'
check "a required check's app changed, read with the workflow's token" fail "main/required_checks" \
  "$work/tokenchecks.json" --baseline "$work/baseline.json"
variant nopolicy 'del a["/environments/release-signing/deployment-branch-policies?per_page=100"]'
check "an unreadable branch policy fails the comparison" fail "public settings must be readable" \
  "$work/nopolicy.json" --baseline "$work/baseline.json" --require-admin
check "... and --write" fail "public settings must be readable" "$work/nopolicy.json" --write "$work/nopolicy-base.json"
[[ ! -e "$work/nopolicy-base.json" ]] || { echo "FAIL: --write recorded an unreadable setting"; fail=1; }
check "--write --require-admin needs the admin settings readable" fail "require-admin: not readable" \
  "$work/token.json" --write "$work/partial.json" --require-admin
variant norule 'del a["/rulesets/7"]'
check "an unreadable ruleset fails" fail "must be readable" "$work/norule.json" --baseline "$work/baseline.json"

if python3 -I -B - "$drift" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("drift", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
assert m.merge_pages([[1, 2], [3]]) == [1, 2, 3]
assert m.merge_pages([{"total_count": 3, "environments": [1, 2]}, {"total_count": 3, "environments": [3]}]) == \
    {"total_count": 3, "environments": [1, 2, 3]}
assert m.merge_pages([{"enabled": True}]) == {"enabled": True}
PY
then echo "ok: pages are joined"; else echo "FAIL: pages are joined"; fail=1; fi

# The committed baseline is one this script wrote: public settings only.
if python3 -I - "$here/settings-baseline.json" <<'PY'
import json, sys
b = json.load(open(sys.argv[1]))
assert set(b) == {"environments", "rulesets", "main"}, sorted(b)
assert set(b["main"]) == {"protected", "required_checks"}, sorted(b["main"])
assert {"release", "release-signing"} <= set(b["environments"]), sorted(b["environments"])
assert "<unreadable>" not in json.dumps(b) and "bypass_actors" not in json.dumps(b)
PY
then echo "ok: the committed baseline"; else echo "FAIL: the committed baseline"; fail=1; fi

exit "$fail"
