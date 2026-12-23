#!/usr/bin/env python3
"""Tells whether the staged pnpm-lock.yaml holds newer versions of the packages it had, and nothing else.

    python3 -I .github/scripts/routine-lockfile-check.py

routine-manifests-only.sh runs it for the weekly dependency update (.github/workflows/deps.yml), which merges on its
own only then. It reads the lockfile as the YAML it is and compares it with HEAD's and with the staged package.json
files. One line on stdout for each reason a person has to look; none when there is nothing to look at:

- every package comes from the registry: its resolution is an integrity and nothing else;
- no package that the lockfile did not have, and the same integrity for a version it had;
- a version it did not have is newer than the ones it had, and as old as pnpm-workspace.yaml's minimumReleaseAge asks
  for, with the registry's own integrity: pnpm looks at the age only when it writes the lockfile, which the agent does;
- every importer entry is the one its package.json asks for: the same specifier, a version that satisfies it, an npm
  alias only where the specifier is one, a link only for workspace:*;
- no direct dependency goes back to an older version;
- every version named in the lockfile is one of its packages, and no setting, override or patch changes.

It asks ROUTINE_REGISTRY (https://registry.npmjs.org) about each version that is new.

Standard library and PyYAML (python3-yaml, on GitHub's Ubuntu runners). scripts/test-routines.sh tests it.
"""

import json
import os
import re
import subprocess
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

import yaml

LOCK = "pnpm-lock.yaml"
GROUPS = ("dependencies", "devDependencies", "optionalDependencies")
INTEGRITY = re.compile(r"sha512-[A-Za-z0-9+/]+=*")
VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?")
RANGE = re.compile(r"([~^]?)(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?")
problems = []


def no(text):
    problems.append(text)


class Strict(yaml.SafeLoader):
    """No key twice and no anchors: two readers of such a file may not see the same thing."""

    def compose_node(self, parent, index):
        event = self.peek_event()
        if isinstance(event, yaml.AliasEvent) or getattr(event, "anchor", None):
            raise yaml.YAMLError("it uses an anchor or an alias")
        return super().compose_node(parent, index)

    def construct_mapping(self, node, deep=False):
        keys = [key.value for key, _ in node.value]
        if len(keys) != len(set(keys)) or "<<" in keys:
            raise yaml.YAMLError("it names a key twice or merges one")
        return super().construct_mapping(node, deep)


# Versions stay text: 1.10 is not the number 1.1.
Strict.yaml_implicit_resolvers = {
    first: [(tag, regexp) for tag, regexp in resolvers if tag in ("tag:yaml.org,2002:bool", "tag:yaml.org,2002:merge")]
    for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
}


def shown(ref, path):
    return subprocess.run(["git", "show", f"{ref}:{path}"], check=True, capture_output=True).stdout.decode()


def lockfile(ref):
    value = yaml.load(shown(ref, LOCK), Loader=Strict)
    if not isinstance(value, dict):
        raise yaml.YAMLError("it is not a mapping")
    return value


def split(key):
    """`@scope/name@1.2.3(peer@1.0.0)` as (`@scope/name`, `1.2.3`)."""
    name, at, version = key.split("(", 1)[0].rpartition("@")
    return (name, version) if at and name else (key, "")


def order(version):
    """What semver sorts by: a prerelease is before its release, numbers before words."""
    match = VERSION.fullmatch(version)
    if match is None:
        return None
    words = match[4].split(".") if match[4] else []
    prerelease = [(0, int(word), "") if word.isdigit() else (1, 0, word) for word in words]
    return tuple(int(part) for part in match.group(1, 2, 3)), not words, prerelease


def satisfies(version, wanted):
    match, have = RANGE.fullmatch(wanted), order(version)
    if match is None or have is None:
        return False
    operator, *parts, prerelease = match.groups()
    given = [int(part) for part in parts if part is not None]
    numbers = have[0]
    if not have[1] and (prerelease is None or list(numbers) != given):
        return False
    floor = ".".join(str(part) for part in given + [0] * (3 - len(given))) + (f"-{prerelease}" if prerelease else "")
    if have < order(floor):
        return False
    if operator == "":
        return numbers == tuple(given) and have == order(floor) if len(given) == 3 else list(numbers[: len(given)]) == given
    if operator == "~":
        return list(numbers[: min(len(given), 2)]) == given[:2]
    # ^: nothing left of the first number that is not zero may change.
    fixed = next((index + 1 for index, number in enumerate(given) if number != 0), len(given))
    return list(numbers[:fixed]) == given[:fixed]


def resolved(name, version):
    """The package an entry `name: version` stands for: another one's name in front makes it an alias."""
    version = version.split("(", 1)[0]
    return (name, version) if VERSION.fullmatch(version) else split(version)


def entries(importer):
    return {(group, name): entry for group in GROUPS for name, entry in (importer.get(group) or {}).items()}


def check_importer(path, importer, before, packages):
    where = LOCK if path == "." else f"{LOCK}, {path}"
    manifest = json.loads(shown("", "package.json" if path == "." else f"{path}/package.json"))
    wanted = {(group, name): spec for group in GROUPS for name, spec in (manifest.get(group) or {}).items()}
    have = entries(importer)
    # pnpm keeps a dependency named in two groups once.
    if {name for _, name in have} != {name for _, name in wanted}:
        no(f"{where}: its dependencies are not those of package.json")
    old = {name: entry for (_, name), entry in entries(before).items()}
    for (group, name), entry in have.items():
        spec, version = entry["specifier"], entry["version"]
        if wanted.get((group, name)) != spec:
            no(f"{where}: {name} is not what package.json asks for")
        elif spec == "workspace:*":
            if entry != old.get(name):
                no(f"{where}: the link to {name} changes")
        else:
            alias = re.fullmatch(r"npm:(.+)@([^@]+)", spec)
            package, range_ = (alias[1], alias[2]) if alias else (name, spec)
            actual, number = resolved(name, version)
            if actual != package:
                no(f"{where}: {name} is another package, {actual}")
            elif not satisfies(number, range_):
                no(f"{where}: {name} {number} is not in {range_}")
            was = resolved(name, old[name]["version"])[1] if name in old else None
            if was is not None and order(was) and order(number) and order(number) < order(was):
                no(f"{where}: {name} goes back from {was} to {number}")
            if f"{actual}@{number}" not in packages:
                no(f"{where}: {name} is not one of the lockfile's packages")


def check_versions(old_packages, packages):
    """The versions the lockfile did not have, against the ones it had and against the registry."""
    had, has = {}, {}
    for versions, keys in ((had, old_packages), (has, packages)):
        for name, version in map(split, keys):
            if order(version):
                versions.setdefault(name, set()).add(version)
    setting = re.search(r"^minimumReleaseAge: *(\d+)$", shown("HEAD", "pnpm-workspace.yaml"), re.MULTILINE)
    if setting is None:
        no("pnpm-workspace.yaml has no minimumReleaseAge to hold new versions to")
        return
    newest_allowed = datetime.now(timezone.utc) - timedelta(minutes=int(setting[1]))
    for name, versions in has.items():
        old = had.get(name)
        if old is None:
            continue
        highest = max(old, key=order)
        if order(max(versions, key=order)) < order(highest):
            no(f"{LOCK}: {name} goes back from {highest} to {max(versions, key=order)}")
            continue
        added = versions - old
        for version in sorted(added, key=order):
            # Newer than every version there was, or than every one of its own major.
            same_major = [other for other in old if order(other)[0][0] == order(version)[0][0]]
            if order(version) < order(max(same_major or old, key=order)):
                no(f"{LOCK} adds an old version, {name} {version}")
        if added:
            check_registry(name, added, packages, newest_allowed)


def check_registry(name, versions, packages, newest_allowed):
    registry = os.environ.get("ROUTINE_REGISTRY", "https://registry.npmjs.org").rstrip("/")
    with urllib.request.urlopen(f"{registry}/{quote(name, safe='@')}", timeout=30) as answer:
        about = json.load(answer)
    for version in versions:
        published = about.get("time", {}).get(version)
        if published is None or version not in about.get("versions", {}):
            no(f"{LOCK}: the registry has no {name} {version}")
        elif datetime.fromisoformat(published.replace("Z", "+00:00")) > newest_allowed:
            no(f"{LOCK}: {name} {version} came out on {published}, too recently")
        elif about["versions"][version]["dist"].get("integrity") != packages[f"{name}@{version}"]["resolution"]["integrity"]:
            no(f"{LOCK}: {name} {version} has another integrity than in the registry")


def check():
    before, after = lockfile("HEAD"), lockfile("")
    held = ("importers", "packages", "snapshots")
    if {k: v for k, v in before.items() if k not in held} != {k: v for k, v in after.items() if k not in held}:
        no(f"{LOCK} changes more than versions (its settings, overrides or patches)")
    packages, old_packages = after.get("packages") or {}, before.get("packages") or {}
    names = {split(key)[0] for key in old_packages}
    for key, package in packages.items():
        name, version = split(key)
        resolution = package.get("resolution")
        if VERSION.fullmatch(version) is None or not isinstance(resolution, dict) or list(resolution) != ["integrity"]:
            no(f"{LOCK}: {key} does not come from the registry")
        elif INTEGRITY.fullmatch(str(resolution["integrity"])) is None:
            no(f"{LOCK}: {key} has no sha512 integrity")
        elif key in old_packages and old_packages[key]["resolution"] != resolution:
            no(f"{LOCK}: {key} has another integrity than before")
        if name not in names:
            no(f"{LOCK} adds the package {name}")
    if not problems:
        check_versions(old_packages, packages)
    aliases = {
        (name, resolved(name, version)[0])
        for snapshot in (before.get("snapshots") or {}).values()
        for group in GROUPS
        for name, version in ((snapshot or {}).get(group) or {}).items()
    }
    for key, snapshot in (after.get("snapshots") or {}).items():
        if key.split("(", 1)[0] not in packages:
            no(f"{LOCK}: {key} is not one of its packages")
        for group in GROUPS:
            for name, version in ((snapshot or {}).get(group) or {}).items():
                package, number = resolved(name, version)
                if f"{package}@{number}" not in packages:
                    no(f"{LOCK}: {key} takes {name} from outside its packages")
                elif package != name and (name, package) not in aliases:
                    no(f"{LOCK}: {key} takes {package} under the name {name}")
    importers, old_importers = after.get("importers") or {}, before.get("importers") or {}
    if set(importers) != set(old_importers):
        no(f"{LOCK} adds or removes a package of the workspace")
        return
    for path, importer in importers.items():
        check_importer(path, importer or {}, old_importers[path] or {}, packages)


try:
    check()
except Exception as error:  # Whatever it cannot read, a person reads.
    no(f"{LOCK} cannot be checked: {type(error).__name__}: {error}")
print("\n".join(" ".join(problem.split()) for problem in problems[:20]), end="\n" if problems else "")
sys.exit(0)
