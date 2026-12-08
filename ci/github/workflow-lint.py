#!/usr/bin/env python3
"""Supply-chain rules for the workflows (#1929), checked on every pull request (ci.yml, `changes`).

  python3 -I ci/github/workflow-lint.py [--root DIR]

1. Every `uses:` in .github/ (steps of workflows and composite actions, and job-level reusable
   workflows) names a local action or workflow (`./…`), or a third-party one at a full 40-hex commit
   SHA. A `docker://` image needs an `@sha256:` digest.
2. The release workflows, and every local action or reusable workflow they reach, restore no Actions
   cache: no Swatinem/rust-cache, no setup-node `cache:` input, no sccache GitHub Actions cache, no
   actions/cache. Runs on main write the caches a tag's run reads, and restoring one extracts a tar
   archive that can write any path on the runner, so an entry would be built into a release that is
   then signed. A local composite action may keep actions/cache steps for other workflows only behind
   `if: inputs.cache == 'true'`, and a release workflow must call it with `cache: 'false'`.
3. Container and service images in the release workflows are pinned by @sha256 digest.

The files are parsed as YAML (PyYAML, part of the hosted Ubuntu runner's Python), so flow style, quoting
and anchors read as GitHub reads them. Exits 1 and prints every break.
"""

import argparse
import pathlib
import re
import sys

try:
    import yaml
except ImportError:  # pragma: no cover
    sys.exit("::error::workflow-lint: needs PyYAML (python3-yaml)")

PINNED = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[^@\s]+)?@[0-9a-f]{40}$")
DOCKER = re.compile(r"^docker://[^@\s]+@sha256:[0-9a-f]{64}$")
RELEASE_WORKFLOWS = ("release.yml", "release-sign.yml", "release-publish-signed.yml")
CACHE_ACTIONS = ("actions/cache", "actions/cache/restore", "actions/cache/save")
GUARD = re.compile(r"^inputs\.cache\s*==\s*'true'$")
COMPILER_CACHE = re.compile(r"RUSTC_WORKSPACE_WRAPPER|RUSTC_WRAPPER|SCCACHE|CARGO_BUILD_RUSTC_WRAPPER", re.I)
CCACHE_CMD = re.compile(r"\b(?:CC|CXX)\s*=\s*['\"]?[^\n;|&]*\bccache\b", re.I)
DOCKER_CMD = re.compile(r"\bdocker\s+(?:run|pull)\b([^\n;|&]*)")
IMAGE_DIGEST = re.compile(r"@sha256:[0-9a-f]{64}$")


class Loader(yaml.SafeLoader):
    pass


# `on:` stays a string key (YAML 1.1 would read it as True); every scalar keeps its text.
Loader.yaml_implicit_resolvers = {
    k: [(tag, rx) for tag, rx in v if tag != "tag:yaml.org,2002:bool"]
    for k, v in yaml.SafeLoader.yaml_implicit_resolvers.items()
}


def load(path: pathlib.Path):
    return yaml.load(path.read_text(encoding="utf-8"), Loader=Loader)  # noqa: S506 (SafeLoader subclass)


def uses_sites(doc):
    """(where, uses, step-or-job mapping) for every `uses:` of a workflow or composite action."""
    if not isinstance(doc, dict):
        return
    jobs = doc.get("jobs")
    if isinstance(jobs, dict):
        for name, job in jobs.items():
            if not isinstance(job, dict):
                continue
            if "uses" in job:
                yield f"jobs.{name}", job["uses"], job
            for i, step in enumerate(job.get("steps") or []):
                if isinstance(step, dict) and "uses" in step:
                    yield f"jobs.{name}.steps[{i}]", step["uses"], step
    runs = doc.get("runs")
    if isinstance(runs, dict):
        for i, step in enumerate(runs.get("steps") or []):
            if isinstance(step, dict) and "uses" in step:
                yield f"runs.steps[{i}]", step["uses"], step


def env_nodes(doc):
    """Every `env:` value in the file (workflow, job, step), mapping or expression."""
    def walk(node):
        if isinstance(node, dict):
            for k, v in node.items():
                if k == "env":
                    yield v
                yield from walk(v)
        elif isinstance(node, list):
            for v in node:
                yield from walk(v)
    yield from walk(doc)


def unpinned_docker_commands(script: str) -> list[str]:
    """`docker run` / `docker pull` commands in `script` whose image is not pinned by @sha256 digest."""
    bad = []
    # Flags of `docker run` / `docker pull` that consume the following token as their value.
    takes_arg = {
        "-e", "--env", "--env-file", "-v", "--volume", "-p", "--publish", "-u", "--user",
        "-w", "--workdir", "--name", "--network", "--net", "--entrypoint", "--platform",
        "--mount", "--label", "-l", "--add-host", "--cap-add", "--cap-drop", "--device",
        "--dns", "--hostname", "-h", "--memory", "-m", "--cpus", "--shm-size", "--ulimit",
        "--restart", "--log-driver", "--log-opt", "--cidfile", "--pull", "--security-opt",
    }
    for m in DOCKER_CMD.finditer(script):
        tokens = m.group(1).split()
        i = 0
        image = None
        while i < len(tokens):
            tok = tokens[i]
            if tok.startswith("-"):
                if "=" not in tok and tok in takes_arg:
                    i += 2
                else:
                    i += 1
                continue
            image = tok.strip("'\"")
            break
        if image and not IMAGE_DIGEST.search(image):
            bad.append(image)
    return bad


def guarded(condition: str) -> bool:
    """`inputs.cache == 'true'` is one term of a plain conjunction: no `||`, `!` or parentheses that could
    let the step run without it."""
    expr = condition.strip()
    if expr.startswith("${{") and expr.endswith("}}"):
        expr = expr[3:-2].strip()
    # Text mixed with an embedded `${{ }}` becomes a format() string, which is always true.
    if "${{" in expr or "}}" in expr:
        return False
    if "||" in expr or "(" in expr or ")" in expr or re.search(r"!(?!=)", expr):
        return False
    return any(GUARD.match(term.strip()) for term in expr.split("&&"))


def run_scripts(doc):
    """(where, script) for every `run:` of a workflow or composite action."""
    if not isinstance(doc, dict):
        return
    for name, job in (doc.get("jobs") or {}).items():
        if isinstance(job, dict):
            for i, step in enumerate(job.get("steps") or []):
                if isinstance(step, dict) and "run" in step:
                    yield f"jobs.{name}.steps[{i}]", str(step["run"])
    runs = doc.get("runs")
    if isinstance(runs, dict):
        for i, step in enumerate(runs.get("steps") or []):
            if isinstance(step, dict) and "run" in step:
                yield f"runs.steps[{i}]", str(step["run"])


def local_target(root: pathlib.Path, ref: str) -> pathlib.Path | None:
    path = root / ref[2:]
    if path.suffix in (".yml", ".yaml"):
        return path
    for name in ("action.yml", "action.yaml"):
        if (path / name).is_file():
            return path / name
    return None


def with_of(site) -> dict:
    return site.get("with") if isinstance(site.get("with"), dict) else {}


def has_cache_steps(doc) -> bool:
    return any(str(ref).split("@", 1)[0].rstrip("/").lower() in CACHE_ACTIONS for _, ref, _ in uses_sites(doc))


def cache_breaks(root: pathlib.Path, path: pathlib.Path, doc) -> list[str]:
    rel = path.relative_to(root)
    composite = isinstance(doc, dict) and "runs" in doc
    errors = []
    for where, ref, site in uses_sites(doc):
        ref = str(ref)
        with_ = with_of(site)
        action = ref.split("@", 1)[0].rstrip("/").lower()
        if action == "swatinem/rust-cache":
            errors.append(f"{rel}: {where}: restores a Rust cache ({ref})")
        elif action == "actions/setup-node" and (
            str(with_.get("cache") or "").strip()
            or str(with_.get("package-manager-cache", "false")).strip().lower() not in ("", "false")
        ):
            errors.append(f"{rel}: {where}: restores a package-manager cache (setup-node)")
        elif action == "actions/setup-go" and str(with_.get("cache", "true")).strip().lower() != "false":
            errors.append(f"{rel}: {where}: setup-go caches by default; set `cache: false`")
        elif action == "astral-sh/setup-uv" and str(with_.get("enable-cache", "true")).strip().lower() != "false":
            errors.append(f"{rel}: {where}: setup-uv caches by default; set `enable-cache: false`")
        elif action == "actions/download-artifact" and str(with_.get("run-id") or "").strip():
            errors.append(f"{rel}: {where}: download-artifact with `run-id` without verified provenance")
        elif action in CACHE_ACTIONS:
            if not (composite and guarded(str(site.get("if") or ""))):
                errors.append(f"{rel}: {where}: an Actions cache ({ref}) in a release build"
                              + (" not behind `if: inputs.cache == 'true' && …`" if composite else ""))
        elif "cache" in action.rsplit("/", 1)[-1]:
            errors.append(f"{rel}: {where}: a caching action ({ref}) in a release build")
        elif not ref.startswith("./") and str(with_.get("cache", "false")).strip().lower() not in ("", "false"):
            errors.append(f"{rel}: {where}: a cache input (`cache: {with_['cache']}`) in a release build")
    if isinstance(doc, dict):
        for name, job in (doc.get("jobs") or {}).items():
            if not isinstance(job, dict):
                continue
            images = []
            container = job.get("container")
            if container is not None:
                images.append(("container", container.get("image") if isinstance(container, dict) else container))
            for svc, spec in (job.get("services") or {}).items():
                images.append((f"services.{svc}", spec.get("image") if isinstance(spec, dict) else spec))
            for where, image in images:
                if not IMAGE_DIGEST.search(str(image or "")):
                    errors.append(f"{rel}: jobs.{name}.{where}: {image}: pin the image by @sha256 digest")
    for env in env_nodes(doc):
        if not isinstance(env, dict):
            errors.append(f"{rel}: env: expression-valued env mapping is not allowed in a release build")
            continue
        for key, val in env.items():
            key_s = str(key)
            if COMPILER_CACHE.search(key_s):
                errors.append(f"{rel}: env {key_s}: a compiler cache in a release build")
            elif key_s.upper() in ("CC", "CXX") and re.search(r"\bccache\b", str(val or ""), re.I):
                errors.append(f"{rel}: env {key_s}: ccache in a release build")
    for where, script in run_scripts(doc):
        if COMPILER_CACHE.search(script) or CCACHE_CMD.search(script):
            errors.append(f"{rel}: {where}: a run script sets up a compiler cache in a release build")
        for image in unpinned_docker_commands(script):
            errors.append(f"{rel}: {where}: docker image `{image}`: pin by @sha256 digest")
    return errors


def lint(root: pathlib.Path) -> list[str]:
    errors = []
    github = root / ".github"
    files = sorted(p for p in github.rglob("*") if p.suffix in (".yml", ".yaml") and p.is_file())
    if not files:
        return [f"{github}: no workflow or action files found"]
    docs = {}
    for path in files:
        rel = path.relative_to(root)
        try:
            docs[path] = load(path)
        except yaml.YAMLError as e:
            errors.append(f"{rel}: not YAML: {e}")
            continue
        for where, ref, _ in uses_sites(docs[path]):
            ref = str(ref).strip()
            if ref.startswith("./"):
                continue
            if ref.startswith("docker://"):
                if not DOCKER.match(ref):
                    errors.append(f"{rel}: {where}: {ref}: pin the image by @sha256 digest")
            elif not PINNED.match(ref):
                errors.append(f"{rel}: {where}: {ref}: pin the action to a full commit SHA")

    # The release workflows and every local action or workflow they reach.
    todo = [github / "workflows" / name for name in RELEASE_WORKFLOWS if (github / "workflows" / name).is_file()]
    seen = set()
    while todo:
        path = todo.pop()
        if path in seen:
            continue
        seen.add(path)
        if path not in docs:
            errors.append(f"{path.relative_to(root)}: used by a release workflow but missing or unreadable")
            continue
        errors += cache_breaks(root, path, docs[path])
        for where, ref, site in uses_sites(docs[path]):
            ref = str(ref).strip()
            if ref.startswith("./"):
                target = local_target(root, ref)
                if target is None:
                    errors.append(f"{path.relative_to(root)}: {where}: {ref}: no such local action")
                    continue
                if target in docs and has_cache_steps(docs[target]) and str(with_of(site).get("cache")) != "false":
                    errors.append(f"{path.relative_to(root)}: {where}: {ref} has Actions cache steps: "
                                  "call it with `cache: 'false'`")
                todo.append(target)
    return errors


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=pathlib.Path(__file__).resolve().parents[2], type=pathlib.Path)
    root = ap.parse_args().root.resolve()
    errors = lint(root)
    for e in errors:
        print(f"::error::workflow-lint: {e}", file=sys.stderr)
    if errors:
        return 1
    print("workflow-lint: every action is pinned by SHA and the release workflows restore no Actions cache")
    return 0


if __name__ == "__main__":
    sys.exit(main())
