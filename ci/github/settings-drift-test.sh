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
check "the same public settings" pass "public settings .* match" "$work/admin.json" --baseline "$work/baseline.json"
if grep -qi 'admin' "$work/out"; then echo "FAIL: the public comparison mentions the admin settings"; fail=1; fi
if python3 -I - "$work/baseline.json" <<'PY'
import json, sys
b = json.load(open(sys.argv[1]))
assert set(b) == {"environments", "rulesets", "main"} and set(b["main"]) == {"protected", "required_checks"}, b
assert all("bypass_actors" not in r for r in b["rulesets"].values()), b
PY
then echo "ok: the committed baseline holds public settings only"; else echo "FAIL: public baseline"; fail=1; fi

# Public settings, read with the workflow's own token (admin-only answers 404, no bypass actors).
variant token 'for k in admin_only: del a[k]
a["/rulesets/7"]["bypass_actors"] = None'
check "the public comparison needs only the workflow's token" pass "public settings .* match" "$work/token.json" \
  --baseline "$work/baseline.json"
variant reviewer 'a["/environments?per_page=100"]["environments"][0]["protection_rules"] = [{"type": "branch_policy"}]'
check "a required reviewer removed" fail "required_reviewers" "$work/reviewer.json" --baseline "$work/baseline.json"
variant bypass 'a["/environments?per_page=100"]["environments"][0]["can_admins_bypass"] = True'
check "admin bypass turned on" fail "can_admins_bypass" "$work/bypass.json" --baseline "$work/baseline.json"
variant policy 'a["/environments/release-signing/deployment-branch-policies?per_page=100"]["branch_policies"].append({"name": "main", "type": "branch"})'
check "a branch allowed to deploy" fail "branch_policies" "$work/policy.json" --baseline "$work/baseline.json"
variant newenv 'a["/environments?per_page=100"]["environments"].append({"name": "x", "protection_rules": []})'
check "a new environment" fail "/environments/x: new" "$work/newenv.json" --baseline "$work/baseline.json"
variant auditenv 'a["/environments?per_page=100"]["environments"].append({"name": "settings-audit", "protection_rules": []})'
check "the audit environment is not part of the baseline" pass "match" "$work/auditenv.json" \
  --baseline "$work/baseline.json"
variant rules 'a["/rulesets/7"]["rules"] = [{"type": "deletion"}]'
check "a ruleset rule removed" fail "rulesets/tags/rules" "$work/rules.json" --baseline "$work/baseline.json"
variant gone 'a["/rulesets?per_page=100&includes_parents=true"] = []'
check "a ruleset deleted" fail "rulesets/tags: in the baseline, gone now" "$work/gone.json" --baseline "$work/baseline.json"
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
  "$work/nopolicy.json" --baseline "$work/baseline.json"
check "... and --write" fail "public settings must be readable" "$work/nopolicy.json" --write "$work/nopolicy-base.json"
[[ ! -e "$work/nopolicy-base.json" ]] || { echo "FAIL: --write recorded an unreadable setting"; fail=1; }
check "--write --require-admin needs the admin settings readable" fail "require-admin: not readable" \
  "$work/token.json" --write "$work/partial.json" --require-admin
check "--write records the public settings with the workflow's token" pass "wrote" "$work/token.json" \
  --write "$work/public.json"
cmp -s "$work/public.json" "$work/baseline.json" || { echo "FAIL: the public baseline depends on the token"; fail=1; }
check "--print-admin refuses what it cannot read" fail "needs a token that reads every setting" "$work/token.json" \
  --print-admin
variant norule 'del a["/rulesets/7"]'
check "an unreadable ruleset fails" fail "must be readable" "$work/norule.json" --baseline "$work/baseline.json"

# Admin-only settings: one outcome line, the same whatever failed.
admin_baseline=$(run "$work/admin.json" --print-admin)
generic='^::error::settings-drift: the admin-only settings could not be verified'
SETTINGS_ADMIN_BASELINE=$admin_baseline check "the same admin settings" pass "admin-only settings match" \
  "$work/admin.json" --admin
SETTINGS_ADMIN_BASELINE='' check "no admin baseline" fail "$generic" "$work/admin.json" --admin
cp "$work/out" "$work/unset.out"
SETTINGS_ADMIN_BASELINE=$admin_baseline check "admin settings the token cannot read" fail "$generic" "$work/token.json" --admin
cmp -s "$work/out" "$work/unset.out" || { echo "FAIL: an unreadable setting logs differently from no baseline"; fail=1; }
SETTINGS_ADMIN_BASELINE='not json' check "an admin baseline that is not JSON" fail "$generic" "$work/admin.json" --admin
cmp -s "$work/out" "$work/unset.out" || { echo "FAIL: a bad baseline logs differently from no baseline"; fail=1; }
# settings-drift.yml passes the workflow's token in place of an unset secret, for the baseline and for GH_TOKEN.
SETTINGS_ADMIN_BASELINE="ghs_$(printf '%036d' 0)" check "the workflow token as the admin baseline" fail "$generic" \
  "$work/admin.json" --admin
cmp -s "$work/out" "$work/unset.out" || { echo "FAIL: the token fallback logs differently from no baseline"; fail=1; }
SETTINGS_ADMIN_BASELINE="ghs_$(printf '%036d' 0)" check "... with the workflow token reading the settings" fail \
  "$generic" "$work/token.json" --admin
cmp -s "$work/out" "$work/unset.out" || { echo "FAIL: both fallbacks log differently from no baseline"; fail=1; }
if grep -q 'ghs_' "$work/out"; then echo "FAIL: the admin check printed the baseline"; fail=1; fi
for edit in 'a["/rulesets/7"]["bypass_actors"] = [{"actor_id": 5, "actor_type": "Team", "bypass_mode": "always"}]' \
  'a["/immutable-releases"]["enabled"] = False' \
  'a["/actions/permissions"]["sha_pinning_required"] = False' \
  'a["/branches/main/protection"]["required_pull_request_reviews"]["require_code_owner_reviews"] = False' \
  'a["/collaborators?per_page=100"].append({"login": "x", "role_name": "write"})' \
  'a["/keys?per_page=100"].append({"id": 9, "read_only": False, "title": "x"})' \
  'a["/hooks?per_page=100"].append({"id": 3, "active": True, "events": ["push"], "config": {"url": "https://x"}})' \
  'a["/actions/oidc/customization/sub"] = {"use_default": False, "include_claim_keys": ["repo"]}'; do
  variant adm "$edit"
  SETTINGS_ADMIN_BASELINE=$admin_baseline check "admin drift: ${edit:0:60}" fail "$generic" "$work/adm.json" --admin
  cmp -s "$work/out" "$work/unset.out" || { echo "FAIL: admin drift logs differently from no baseline: $edit"; fail=1; }
done
variant adm 'a["/immutable-releases"]["enabled"] = False'
SETTINGS_ADMIN_BASELINE=$admin_baseline check "--explain names the path" fail "/admin/immutable_releases" \
  "$work/adm.json" --admin --explain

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
