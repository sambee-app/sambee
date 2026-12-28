#!/usr/bin/env bash

# Push the updated Tauri manifests and lockfiles to one branch, then maintain
# one issue with a link that opens the pull request. A maintainer opens it, so
# GitHub Actions doesn't need permission to create and approve pull requests.
#
# Requires jq, GH_TOKEN, GITHUB_REPOSITORY, and a checkout of main with full
# history. Each step can run again safely after a failure.

set -euo pipefail

readonly BASE_BRANCH="main"
readonly UPDATE_BRANCH="automation/companion-tauri"
readonly PR_TITLE="deps(companion): update Tauri packages and crates"
readonly ISSUE_TITLE="Companion: Tauri update ready"
readonly LABELS=(dependencies companion rust)
readonly BOT_NAME="github-actions[bot]"
readonly BOT_EMAIL="41898282+github-actions[bot]@users.noreply.github.com"
readonly UPDATED_FILES=(
  companion/package.json
  companion/package-lock.json
  companion/src-tauri/Cargo.toml
  companion/src-tauri/Cargo.lock
)

if [[ $# -ne 1 || ! -f "$1" ]]; then
  echo "Usage: publish_companion_tauri_update.sh <version-list-file>" >&2
  exit 2
fi
readonly VERSION_LIST_FILE="$1"
readonly ISSUES_API="repos/$GITHUB_REPOSITORY/issues"

pull_request_url() {
  local body="Updates the Companion's Tauri npm packages and Rust crates together."
  if [[ -n "$1" ]]; then
    body+=$'\n\n'"Closes #$1, which lists the new versions."
  fi
  jq --null-input --raw-output \
    --arg base "${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY/compare/$BASE_BRANCH...$UPDATE_BRANCH" \
    --arg title "$PR_TITLE" \
    --arg body "$body" \
    '$base + "?quick_pull=1&title=" + ($title | @uri) + "&body=" + ($body | @uri) + "&labels=" + ($ARGS.positional | join(",") | @uri)' \
    --args "${LABELS[@]}"
}

issue_body() {
  local url
  url="$(pull_request_url "$1")"
  # shellcheck disable=SC2016 # Literal Markdown backticks.
  printf 'New Tauri versions are ready on the `%s` branch:\n\n' "$UPDATE_BRANCH"
  cat "$VERSION_LIST_FILE"
  printf '\n**[Open the pull request](%s)**\n\n' "$url"
  printf 'This issue closes when you merge the pull request. If you add commits to the branch, the workflow stops refreshing it.\n'
}

# The author filter ignores issues that other people open with the same title.
issue_number="$(gh api "$ISSUES_API?state=open&creator=github-actions%5Bbot%5D&per_page=100" \
  --jq "map(select(.title == \"$ISSUE_TITLE\")) | .[0].number // empty")"

if git diff --quiet HEAD -- "${UPDATED_FILES[@]}"; then
  echo "The Companion already uses the newest compatible Tauri versions."
  if [[ -n "$issue_number" ]]; then
    gh api --silent --method PATCH "$ISSUES_API/$issue_number" --raw-field state=closed
    echo "Closed issue #$issue_number."
  fi
  exit 0
fi

pr_number="$(gh pr list --base "$BASE_BRANCH" --head "$UPDATE_BRANCH" --state open \
  --json number,isCrossRepository --jq 'map(select(.isCrossRepository | not)) | .[0].number // empty')"
remote_ref="$(git ls-remote --heads origin "refs/heads/$UPDATE_BRANCH")"
remote_sha="${remote_ref%%[[:space:]]*}"
branch_is_current=false

# Without an open issue or pull request, the branch is left over from an earlier update.
if [[ -n "$remote_sha" && -n "$pr_number$issue_number" ]]; then
  git fetch --no-tags origin "$remote_sha"

  # Never overwrite fixes that a maintainer added to the update.
  authors="$(git log --format=%ae "HEAD..$remote_sha")"
  if grep -Fxvq "$BOT_EMAIL" <<< "$authors"; then
    echo "::warning::Branch $UPDATE_BRANCH contains commits from a maintainer, so this run didn't change it. Merge its pull request or delete the branch to get newer Tauri versions."
    exit 0
  fi

  # Matching files aren't enough: main can change so that the branch conflicts.
  # Keep the branch only if a merge into main gives exactly the resolved files.
  if merged_tree="$(git merge-tree --write-tree HEAD "$remote_sha")" &&
    git diff --quiet "$merged_tree" -- "${UPDATED_FILES[@]}"; then
    branch_is_current=true
  fi
fi

if [[ "$branch_is_current" == true ]]; then
  echo "Branch $UPDATE_BRANCH already contains these versions and merges cleanly."
else
  git switch --force-create "$UPDATE_BRANCH"
  git add -- "${UPDATED_FILES[@]}"
  git -c user.name="$BOT_NAME" -c user.email="$BOT_EMAIL" commit --message "$PR_TITLE"
  # The lease rejects the push if someone changed the branch after the check above.
  git push --force-with-lease="refs/heads/$UPDATE_BRANCH:$remote_sha" origin "HEAD:refs/heads/$UPDATE_BRANCH"
  if [[ -n "$pr_number" ]]; then
    echo "::notice::Refreshed pull request #$pr_number. Select 'Approve workflows to run' there to start CI."
  fi
fi

if [[ -z "$issue_number" && -z "$pr_number" ]]; then
  label_fields=()
  for label in "${LABELS[@]}"; do
    label_fields+=(--raw-field "labels[]=$label")
  done
  issue_number="$(issue_body "" | gh api --method POST "$ISSUES_API" --raw-field "title=$ISSUE_TITLE" \
    --field body=@- "${label_fields[@]}" --jq .number)"
  echo "::notice::Opened issue #$issue_number with the link to create the pull request."
fi

# This also adds the issue number to the link in a new issue, so that the merge closes it.
if [[ -n "$issue_number" ]]; then
  issue_body "$issue_number" | gh api --silent --method PATCH "$ISSUES_API/$issue_number" --field body=@-
fi
