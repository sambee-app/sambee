#!/usr/bin/env bash

# Commit the updated Tauri manifests and lockfiles, then open or refresh one
# pull request. Requires GH_TOKEN and a checkout of main with full history.

set -euo pipefail

readonly BASE_BRANCH="main"
readonly UPDATE_BRANCH="automation/companion-tauri"
readonly TITLE="deps(companion): update Tauri packages and crates"
readonly BOT_NAME="github-actions[bot]"
readonly BOT_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"
readonly UPDATED_FILES=(
  companion/package.json
  companion/package-lock.json
  companion/src-tauri/Cargo.toml
  companion/src-tauri/Cargo.lock
)

if [[ $# -ne 1 || ! -f "$1" ]]; then
  echo "Usage: publish_companion_tauri_update.sh <pull-request-body-file>" >&2
  exit 2
fi
readonly BODY_FILE="$1"

if git diff --quiet HEAD -- "${UPDATED_FILES[@]}"; then
  echo "The Companion already uses the newest compatible Tauri versions."
  exit 0
fi

pr_number="$(gh pr list --base "$BASE_BRANCH" --head "$UPDATE_BRANCH" --state open \
  --json number,isCrossRepository --jq 'map(select(.isCrossRepository | not)) | .[0].number // empty')"
remote_ref="$(git ls-remote --heads origin "refs/heads/$UPDATE_BRANCH")"
remote_sha="${remote_ref%%[[:space:]]*}"

if [[ -n "$pr_number" && -n "$remote_sha" ]]; then
  git fetch --no-tags origin "$remote_sha"

  # Never overwrite fixes that a maintainer added to the open pull request.
  authors="$(git log --format=%ae "HEAD..$remote_sha")"
  if grep -Fxvq "$BOT_EMAIL" <<< "$authors"; then
    echo "::warning::Pull request #$pr_number contains commits from a maintainer, so this run didn't change it. Merge or close it to get newer Tauri versions."
    exit 0
  fi

  if git diff --quiet "$remote_sha" -- "${UPDATED_FILES[@]}"; then
    echo "Pull request #$pr_number already contains these versions."
    exit 0
  fi
fi

git switch --force-create "$UPDATE_BRANCH"
git add -- "${UPDATED_FILES[@]}"
git -c user.name="$BOT_NAME" -c user.email="$BOT_EMAIL" commit --message "$TITLE"
# The lease rejects the push if someone changed the branch after the check above.
git push --force-with-lease="refs/heads/$UPDATE_BRANCH:$remote_sha" origin "HEAD:refs/heads/$UPDATE_BRANCH"

if [[ -n "$pr_number" ]]; then
  gh api --silent --method PATCH "repos/{owner}/{repo}/pulls/$pr_number" --field "body=@$BODY_FILE"
  echo "Updated pull request #$pr_number."
elif ! gh pr create --base "$BASE_BRANCH" --head "$UPDATE_BRANCH" --title "$TITLE" --body-file "$BODY_FILE" \
  --label dependencies --label companion --label rust; then
  echo "::error::Could not open the Tauri pull request. In the repository's Actions settings, make sure that 'Allow GitHub Actions to create and approve pull requests' is on, then run this workflow again." >&2
  exit 1
fi
