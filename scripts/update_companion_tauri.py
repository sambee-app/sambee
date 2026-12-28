"""Update the Companion's Tauri npm packages and Rust crates together.

Tauri crates share strict `tauri-utils` version limits, so Cargo rejects most
single-crate updates. The npm packages must also stay on the same major.minor
versions as their crates. This script updates both sides in one step, within
the major versions that the manifests allow.

Tool output goes to stderr. A Markdown list of the changed versions goes to
stdout. Package scripts and build scripts don't run.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import check_tauri_version_alignment as alignment

PACKAGE_JSON_PATH = alignment.COMPANION_DIR / "package.json"
CARGO_TOML_PATH = alignment.CARGO_LOCK_PATH.with_name("Cargo.toml")

TAURI_NPM_SCOPE = "@tauri-apps/"
TAURI_CRATE = "tauri"
TAURI_CRATE_PREFIX = "tauri-"
NPM_DEPENDENCY_SECTIONS = ("dependencies", "devDependencies")

# Matches `tauri-x = "=1.2.3"` and `tauri-x = { version = "=1.2.3", ... }`.
EXACT_PIN = re.compile(
    r'^(?P<prefix>(?P<name>tauri(?:-[\w-]+)?)\s*=\s*(?:\{[^}\n]*?\bversion\s*=\s*)?")'
    r'=\s*(?P<version>\d[^"]*)',
    re.MULTILINE,
)


def is_tauri_crate(name: str) -> bool:
    return name == TAURI_CRATE or name.startswith(TAURI_CRATE_PREFIX)


def npm_packages(package_json: dict) -> list[str]:
    """Return the direct Tauri npm dependencies."""

    return sorted(
        name
        for section in NPM_DEPENDENCY_SECTIONS
        for name in package_json.get(section, {})
        if name.startswith(TAURI_NPM_SCOPE)
    )


def npm_versions(package_lock: dict, packages: list[str]) -> dict[str, str]:
    return {
        name: package_lock["packages"][f"node_modules/{name}"]["version"]
        for name in packages
    }


def crate_versions(cargo_lock: dict) -> dict[str, list[str]]:
    """Return every locked version of each Tauri crate."""

    versions: dict[str, list[str]] = {}
    for package in cargo_lock["package"]:
        if is_tauri_crate(package["name"]):
            versions.setdefault(package["name"], []).append(package["version"])
    return versions


def replace_exact_pins(
    manifest: str, requirement_for: Callable[[str, str], str]
) -> str:
    """Replace each exact Tauri requirement with `requirement_for(name, version)`."""

    return EXACT_PIN.sub(
        lambda match: (
            match["prefix"] + requirement_for(match["name"], match["version"])
        ),
        manifest,
    )


def run(command: list[str], working_directory: Path) -> None:
    print(f"+ {' '.join(command)}", file=sys.stderr, flush=True)
    subprocess.run(command, cwd=working_directory, check=True, stdout=sys.stderr)


def update_npm(packages: list[str]) -> None:
    run(
        [
            "npm",
            "update",
            "--save",
            "--package-lock-only",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            *packages,
        ],
        alignment.COMPANION_DIR,
    )


def update_crates() -> None:
    """Update all Tauri crates and move exact pins to the resolved versions."""

    original = CARGO_TOML_PATH.read_text(encoding="utf-8")
    specs = [
        f"{name}@{version}"
        for name, versions in crate_versions(alignment.read_cargo_lock()).items()
        for version in versions
    ]

    def resolved_pin(name: str, _version: str) -> str:
        versions = crate_versions(alignment.read_cargo_lock()).get(name, [])
        if len(versions) != 1:
            raise ValueError(
                f"Expected one locked version of {name}, found {versions or 'none'}"
            )
        return f"={versions[0]}"

    updated = original
    try:
        # An exact pin holds back every crate that shares its limits. Allow its
        # whole major version while Cargo resolves the group.
        CARGO_TOML_PATH.write_text(
            replace_exact_pins(original, lambda _name, version: version.split(".")[0]),
            encoding="utf-8",
        )
        run(["cargo", "update", *specs], CARGO_TOML_PATH.parent)
        updated = replace_exact_pins(original, resolved_pin)
    finally:
        CARGO_TOML_PATH.write_text(updated, encoding="utf-8")

    run(["cargo", "update", "--workspace", "--locked"], CARGO_TOML_PATH.parent)


def locked_versions(packages: list[str]) -> dict[str, str]:
    crates = crate_versions(alignment.read_cargo_lock())
    return npm_versions(alignment.read_package_lock(), packages) | {
        name: ", ".join(versions) for name, versions in crates.items()
    }


def format_changes(before: dict[str, str], after: dict[str, str]) -> list[str]:
    return [
        f"- `{name}`: {before.get(name, 'none')} → {after.get(name, 'removed')}"
        for name in sorted(before.keys() | after.keys())
        if before.get(name) != after.get(name)
    ]


def main() -> int:
    try:
        packages = npm_packages(
            json.loads(PACKAGE_JSON_PATH.read_text(encoding="utf-8"))
        )
        if not packages:
            raise ValueError(f"No {TAURI_NPM_SCOPE} packages in {PACKAGE_JSON_PATH}")
        before = locked_versions(packages)
        update_npm(packages)
        update_crates()
        mismatches = alignment.find_mismatches(
            alignment.collect_js_versions(alignment.read_package_lock()),
            alignment.collect_rust_versions(alignment.read_cargo_lock()),
        )
        after = locked_versions(packages)
    except subprocess.CalledProcessError as exc:
        print(
            f"Tauri update stopped: {exc.cmd[0]} exited with code {exc.returncode}. "
            "Read its output above. Restore the Companion manifests and lockfiles "
            "with Git before you try again.",
            file=sys.stderr,
        )
        return 1
    except (OSError, KeyError, ValueError) as exc:
        print(
            "Tauri update could not process the Companion manifests or lockfiles: "
            f"{exc!r}. Restore them with Git before you try again.",
            file=sys.stderr,
        )
        return 1

    if mismatches:
        print("The newest Tauri npm packages and crates don't align:", file=sys.stderr)
        for mismatch in mismatches:
            print(f"- {mismatch}", file=sys.stderr)
        print(
            "One side of a release is probably not published yet. Try again later, "
            "or select matching versions manually.",
            file=sys.stderr,
        )
        return 1

    for change in format_changes(before, after):
        print(change)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
