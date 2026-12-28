import importlib.util
import json
import os
import re
import subprocess
from pathlib import Path
from types import ModuleType
from urllib.parse import parse_qs, urlsplit

import pytest
import yaml

WORKSPACE = Path(__file__).parents[2]
PUBLISH_SCRIPT = WORKSPACE / ".github/scripts/publish_companion_tauri_update.sh"
UPDATE_BRANCH = "automation/companion-tauri"
BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com"
CARGO_LOCK_PATH = "companion/src-tauri/Cargo.lock"
UPDATED_FILES = (
    "companion/package.json",
    "companion/package-lock.json",
    "companion/src-tauri/Cargo.toml",
    CARGO_LOCK_PATH,
)
NEW_ISSUE = "7"
FAKE_GH = f"""#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
if [[ "$*" == *"body=@-"* ]]; then cat >> "$GH_LOG"; fi
if [[ "$1 $2" == "pr list" ]]; then echo "$OPEN_PR"; fi
if [[ "$*" == *"creator="* ]]; then echo "$OPEN_ISSUE"; fi
if [[ "$*" == *"--method POST"* ]]; then echo "{NEW_ISSUE}"; fi
"""


@pytest.fixture
def updater(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    monkeypatch.syspath_prepend(str(WORKSPACE / "scripts"))
    spec = importlib.util.spec_from_file_location("update_companion_tauri", WORKSPACE / "scripts/update_companion_tauri.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def cargo_lock(dialog: str) -> str:
    return f'[[package]]\nname = "tauri"\nversion = "2.12.2"\n\n[[package]]\nname = "tauri-plugin-dialog"\nversion = "{dialog}"\n'


@pytest.mark.parametrize(
    "requirement",
    ['tauri-plugin-dialog = "=2.8.3"', 'tauri-plugin-dialog = { version = "=2.8.3", features = ["x"] }'],
)
def test_crate_update_relaxes_exact_pins_only_while_cargo_resolves(
    updater: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, requirement: str
) -> None:
    manifest = tmp_path / "Cargo.toml"
    lockfile = tmp_path / "Cargo.lock"
    unrelated = 'rust-ini = "=0.21.3"\ntauri = { version = "2", features = ["tray-icon"] }\n'
    manifest.write_text(f"{requirement}\n{unrelated}", encoding="utf-8")
    lockfile.write_text(cargo_lock("2.8.3"), encoding="utf-8")
    monkeypatch.setattr(updater, "CARGO_TOML_PATH", manifest)
    monkeypatch.setattr(updater.alignment, "CARGO_LOCK_PATH", lockfile)
    commands: list[list[str]] = []

    def resolve(command: list[str], _working_directory: Path) -> None:
        commands.append(command)
        if "--locked" not in command:
            assert manifest.read_text(encoding="utf-8") == f"{requirement.replace('=2.8.3', '2')}\n{unrelated}"
            lockfile.write_text(cargo_lock("2.9.0"), encoding="utf-8")

    monkeypatch.setattr(updater, "run", resolve)
    updater.update_crates()

    assert commands[0] == ["cargo", "update", "tauri@2.12.2", "tauri-plugin-dialog@2.8.3"]
    assert manifest.read_text(encoding="utf-8") == f"{requirement.replace('2.8.3', '2.9.0')}\n{unrelated}"


def test_failed_crate_update_restores_the_manifest(updater: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    manifest = tmp_path / "Cargo.toml"
    lockfile = tmp_path / "Cargo.lock"
    manifest.write_text('tauri-plugin-dialog = "=2.8.3"\n', encoding="utf-8")
    lockfile.write_text(cargo_lock("2.8.3"), encoding="utf-8")
    monkeypatch.setattr(updater, "CARGO_TOML_PATH", manifest)
    monkeypatch.setattr(updater.alignment, "CARGO_LOCK_PATH", lockfile)

    def fail(command: list[str], _working_directory: Path) -> None:
        raise subprocess.CalledProcessError(101, command)

    monkeypatch.setattr(updater, "run", fail)
    with pytest.raises(subprocess.CalledProcessError):
        updater.update_crates()

    assert manifest.read_text(encoding="utf-8") == 'tauri-plugin-dialog = "=2.8.3"\n'


def test_misaligned_versions_fail_without_a_change_list(
    updater: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    package_json = tmp_path / "package.json"
    package_lock = tmp_path / "package-lock.json"
    lockfile = tmp_path / "Cargo.lock"
    package_json.write_text(json.dumps({"dependencies": {"@tauri-apps/api": "^2.12.4"}}), encoding="utf-8")
    package_lock.write_text(json.dumps({"packages": {"node_modules/@tauri-apps/api": {"version": "2.13.0"}}}), encoding="utf-8")
    lockfile.write_text(cargo_lock("2.8.3"), encoding="utf-8")
    monkeypatch.setattr(updater, "PACKAGE_JSON_PATH", package_json)
    monkeypatch.setattr(updater.alignment, "PACKAGE_LOCK_PATH", package_lock)
    monkeypatch.setattr(updater.alignment, "CARGO_LOCK_PATH", lockfile)
    monkeypatch.setattr(updater, "update_npm", lambda _packages: None)
    monkeypatch.setattr(updater, "update_crates", lambda: None)

    assert updater.main() == 1

    output = capsys.readouterr()
    assert output.out == ""
    assert "@tauri-apps/api (2.13.0) does not match tauri (2.12.2)" in output.err


class Repository:
    """A checkout with a local origin and a fake GitHub CLI."""

    def __init__(self, root: Path) -> None:
        self.checkout = root / "checkout"
        self.origin = root / "origin.git"
        self.log = root / "gh.log"
        self.versions = root / "versions.md"
        self.bin = root / "bin"
        self.bin.mkdir()
        self.log.touch()
        self.versions.write_text("- `tauri`: 1 → 2\n", encoding="utf-8")
        gh = self.bin / "gh"
        gh.write_text(FAKE_GH, encoding="utf-8")
        gh.chmod(0o755)
        subprocess.run(["git", "init", "--quiet", "--bare", str(self.origin)], check=True)
        subprocess.run(["git", "init", "--quiet", "--initial-branch=main", str(self.checkout)], check=True)
        self.git("remote", "add", "origin", str(self.origin))
        for path in UPDATED_FILES:
            (self.checkout / path).parent.mkdir(parents=True, exist_ok=True)
            (self.checkout / path).write_text("old\n", encoding="utf-8")
        self.commit("maintainer@example.com")
        self.git("push", "--quiet", "origin", "main")

    def git(self, *arguments: str) -> str:
        return subprocess.run(["git", *arguments], cwd=self.checkout, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, email: str) -> None:
        self.git("add", "--all")
        self.git("-c", "user.name=Test", "-c", f"user.email={email}", "commit", "--quiet", "--message", "change")

    def set_lockfile(self, content: str) -> None:
        (self.checkout / CARGO_LOCK_PATH).write_text(content, encoding="utf-8")

    def push_update_branch(self, content: str, email: str) -> str:
        self.git("switch", "--quiet", "--create", "existing")
        self.set_lockfile(content)
        self.commit(email)
        self.git("push", "--quiet", "origin", f"HEAD:{UPDATE_BRANCH}")
        self.git("switch", "--quiet", "main")
        return self.remote_branch()

    def remote_branch(self) -> str:
        return self.git("ls-remote", "origin", f"refs/heads/{UPDATE_BRANCH}").split("\t")[0]

    def remote_lockfile(self) -> str:
        self.git("fetch", "--quiet", "origin", UPDATE_BRANCH)
        return self.git("show", f"FETCH_HEAD:{CARGO_LOCK_PATH}")

    def publish(self, open_pr: str = "", open_issue: str = "") -> str:
        environment = os.environ | {
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "GH_LOG": str(self.log),
            "GITHUB_REPOSITORY": "sambee-app/sambee",
            "GITHUB_SERVER_URL": "https://github.com",
            "OPEN_PR": open_pr,
            "OPEN_ISSUE": open_issue,
        }
        result = subprocess.run(
            ["bash", str(PUBLISH_SCRIPT), str(self.versions)], cwd=self.checkout, env=environment, capture_output=True, text=True
        )
        assert result.returncode == 0, result.stderr
        return result.stdout

    def gh_calls(self) -> str:
        return self.log.read_text(encoding="utf-8")


@pytest.fixture
def repository(tmp_path: Path) -> Repository:
    return Repository(tmp_path)


def test_publish_closes_an_obsolete_issue_without_version_changes(repository: Repository) -> None:
    repository.publish(open_issue="7")

    assert "--method PATCH repos/sambee-app/sambee/issues/7 --raw-field state=closed" in repository.gh_calls()
    assert repository.remote_branch() == ""


def test_publish_replaces_a_leftover_branch_and_links_the_pull_request_form(repository: Repository) -> None:
    repository.push_update_branch("stale\n", "maintainer@example.com")
    repository.set_lockfile("new\n")

    repository.publish()

    assert repository.remote_lockfile() == "new"
    calls = repository.gh_calls()
    assert "pr create" not in calls
    assert calls.index("--method POST") < calls.index(f"--method PATCH repos/sambee-app/sambee/issues/{NEW_ISSUE}")
    assert "- `tauri`: 1 → 2" in calls
    link = re.findall(r"\[Open the pull request\]\((\S+)\)", calls)[-1]
    url = urlsplit(link)
    query = parse_qs(url.query, strict_parsing=True)
    assert url.path == f"/sambee-app/sambee/compare/main...{UPDATE_BRANCH}"
    assert query["quick_pull"] == ["1"]
    assert query["title"] == ["deps(companion): update Tauri packages and crates"]
    assert query["labels"] == ["dependencies,companion,rust"]
    assert f"Closes #{NEW_ISSUE}" in query["body"][0]


@pytest.mark.parametrize("references", [{"open_pr": "42"}, {"open_issue": "7"}, {"open_pr": "42", "open_issue": "7"}])
def test_publish_refreshes_its_own_pending_update(repository: Repository, references: dict[str, str]) -> None:
    repository.push_update_branch("previous\n", BOT_EMAIL)
    repository.set_lockfile("new\n")

    repository.publish(**references)

    assert repository.remote_lockfile() == "new"
    assert "--method POST" not in repository.gh_calls()
    assert ("--method PATCH" in repository.gh_calls()) == ("open_issue" in references)


@pytest.mark.parametrize("references", [{"open_pr": "42"}, {"open_issue": "7"}])
def test_publish_keeps_maintainer_commits_even_if_they_conflict(repository: Repository, references: dict[str, str]) -> None:
    branch = repository.push_update_branch("fixed\n", "maintainer@example.com")
    repository.set_lockfile("intermediate\n")
    repository.commit("maintainer@example.com")
    repository.set_lockfile("new\n")

    output = repository.publish(**references)

    assert "contains commits from a maintainer" in output
    assert repository.remote_branch() == branch


def lockfile(tauri: str, unrelated: str = "1") -> str:
    """Return two entries that are far enough apart to merge independently."""

    return "\n".join([f"tauri {tauri}", *map(str, range(10)), f"unrelated {unrelated}", ""])


@pytest.mark.parametrize(
    ("main", "resolved", "refreshed"),
    [
        pytest.param(lockfile("1"), lockfile("3"), False, id="unchanged-main"),
        pytest.param(lockfile("1", "2"), lockfile("3", "2"), False, id="clean-merge-gives-resolved-files"),
        pytest.param(lockfile("2"), lockfile("3"), True, id="same-versions-but-conflict"),
    ],
)
def test_publish_keeps_the_branch_only_if_its_merge_gives_the_resolved_files(
    repository: Repository, main: str, resolved: str, refreshed: bool
) -> None:
    repository.set_lockfile(lockfile("1"))
    repository.commit("maintainer@example.com")
    branch = repository.push_update_branch(lockfile("3"), BOT_EMAIL)
    if main != lockfile("1"):
        repository.set_lockfile(main)
        repository.commit("maintainer@example.com")
    repository.set_lockfile(resolved)

    repository.publish(open_pr="42", open_issue="7")

    assert (repository.remote_branch() != branch) == refreshed
    repository.git("fetch", "--quiet", "origin", UPDATE_BRANCH)
    merged_tree = repository.git("merge-tree", "--write-tree", "main", "FETCH_HEAD")
    assert repository.git("show", f"{merged_tree}:{CARGO_LOCK_PATH}") == resolved.strip()
    assert "--method PATCH repos/sambee-app/sambee/issues/7" in repository.gh_calls()


def test_update_workflow_cannot_create_or_approve_pull_requests() -> None:
    workflow = yaml.safe_load((WORKSPACE / ".github/workflows/update-companion-tauri.yml").read_text(encoding="utf-8"))

    assert workflow["jobs"]["update"]["permissions"] == {"contents": "write", "issues": "write", "pull-requests": "read"}
