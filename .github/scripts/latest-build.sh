#!/usr/bin/env bash
# Stages, and with --publish publishes, the rolling `latest-build` GitHub
# Release from a master commit whose Windows installer, Desktop CI and Python
# tests workflows all succeeded. Used by .github/workflows/latest-build.yml;
# also runnable locally (with `gh` signed in) as a dry run:
#
#   .github/scripts/latest-build.sh --sha <commit> [--event push|pull_request] [--out <dir>] [--publish]
#
# Without --publish nothing on GitHub changes: the assets and release notes are
# written to --out and summarised. The installer is the unsigned NSIS build
# from CI, renamed to a stable name; it is never rebuilt, signed or modified.
#
# Needs: gh, jq, sha256sum. Environment: GH_TOKEN (in Actions), GITHUB_REPOSITORY
# (or --repo), GITHUB_STEP_SUMMARY and GITHUB_OUTPUT when present.
set -euo pipefail

TAG=latest-build
SETUP_NAME=adversarial-wiki-win-x64-unsigned-setup.exe
SCREENSHOT_NAME=adversarial-wiki-split-screen.png
REQUIRED_WORKFLOWS=(windows-installer.yml desktop-ci.yml python-tests.yml)

repo="${GITHUB_REPOSITORY:-}"
sha=""
event=push
out="latest-build"
publish=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) repo="$2"; shift 2 ;;
    --sha) sha="$2"; shift 2 ;;
    --event) event="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --publish) publish=true; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "Set --repo owner/name" >&2; exit 2; }
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "Set --sha to a full 40-character commit SHA" >&2; exit 2; }
[[ "$event" == push || "$event" == pull_request || "$event" == workflow_dispatch ]] || { echo "Bad --event" >&2; exit 2; }
if $publish && [[ "$event" != push ]]; then
  echo "Only builds of master push commits are published." >&2
  exit 2
fi

summary() { if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then printf '%s\n' "$@" >> "$GITHUB_STEP_SUMMARY"; fi; printf '%s\n' "$@"; }
output() { if [[ -n "${GITHUB_OUTPUT:-}" ]]; then printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"; fi; }
stop() { # Nothing to publish (yet); not an error of this workflow.
  summary "### Latest build: nothing published" "" "$1"
  output ready false
  exit 0
}

short="${sha:0:12}"

# 1. Every required workflow has a finished, successful run for this commit.
installer_run=""
for workflow in "${REQUIRED_WORKFLOWS[@]}"; do
  run="$(gh api "repos/$repo/actions/workflows/$workflow/runs?head_sha=$sha&event=$event&per_page=50" \
    --jq '.workflow_runs | sort_by(.run_number, .run_attempt) | last | if . == null then "" else "\(.id) \(.status) \(.conclusion)" end')"
  if [[ -z "$run" ]]; then
    stop "No \`$workflow\` run for \`$short\` ($event) yet."
  fi
  read -r id status conclusion <<< "$run"
  if [[ "$status" != completed ]]; then
    stop "\`$workflow\` run $id for \`$short\` is still $status; the last workflow to finish publishes."
  fi
  if [[ "$conclusion" != success ]]; then
    stop "\`$workflow\` run $id for \`$short\` ended with **$conclusion**; this commit is not published."
  fi
  if [[ "$workflow" == windows-installer.yml ]]; then installer_run="$id"; fi
done

# 2. Download that run's installer and screenshot artifacts and check them.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
gh run download "$installer_run" --repo "$repo" --dir "$work" \
  --pattern '*-win-x64-unsigned' --pattern "split-screen-screenshot-$short"

installer_dir="$(find "$work" -mindepth 1 -maxdepth 1 -type d -name '*-win-x64-unsigned' | head -n 2)"
[[ -n "$installer_dir" && "$(wc -l <<< "$installer_dir")" -eq 1 ]] || { echo "Expected one installer artifact in run $installer_run" >&2; exit 1; }
mapfile -t setups < <(find "$installer_dir" -maxdepth 1 -type f -name '*-setup.exe')
[[ "${#setups[@]}" -eq 1 ]] || { echo "Expected one *-setup.exe, found ${#setups[@]}" >&2; exit 1; }
setup="${setups[0]}"
screenshot="$work/split-screen-screenshot-$short/$SCREENSHOT_NAME"
[[ -f "$screenshot" ]] || { echo "Missing $SCREENSHOT_NAME in run $installer_run" >&2; exit 1; }
[[ "$(head -c 8 "$screenshot" | od -An -tx1 | tr -d ' \n')" == 89504e470d0a1a0a ]] || { echo "$SCREENSHOT_NAME is not a PNG" >&2; exit 1; }

(cd "$installer_dir" && sha256sum --check --strict SHA256SUMS)
info="$installer_dir/build-info.json"
[[ "$(jq -r .commit "$info")" == "$sha" ]] || { echo "build-info.json is for another commit" >&2; exit 1; }
[[ "$(jq -r .signed "$info")" == false && "$(jq -r .autoUpdate "$info")" == false ]] || { echo "build-info.json does not describe an unsigned build without auto-update" >&2; exit 1; }
version="$(jq -r .version "$info")"
built_at="$(jq -r .builtAt "$info")"
built_date="${built_at:0:10}"

# 3. Stage the assets under their stable names.
rm -rf "$out"
mkdir -p "$out"
cp "$setup" "$out/$SETUP_NAME"
cp "$info" "$out/build-info.json"
cp "$screenshot" "$out/$SCREENSHOT_NAME"
(cd "$out" && sha256sum "$SETUP_NAME" build-info.json "$SCREENSHOT_NAME" > SHA256SUMS && sha256sum --check --strict SHA256SUMS)
setup_sha256="$(sha256sum "$out/$SETUP_NAME" | cut -d' ' -f1)"
[[ "$setup_sha256" == "$(jq -r .installerSha256 "$info")" ]] || { echo "Installer hash differs from build-info.json" >&2; exit 1; }

server="${GITHUB_SERVER_URL:-https://github.com}"
title="Latest build: master @ ${sha:0:7} ($built_date), unsigned Windows x64"
cat > "$out/release-notes.md" <<EOF
**Rolling latest build of \`master\`.** This release is replaced automatically each time a commit on \`master\` passes every check. It is a build channel, not a versioned release: the app version inside is still $version.

| | |
|---|---|
| Commit | [\`$sha\`]($server/$repo/commit/$sha) |
| Built | $built_at |
| Installer | \`$SETUP_NAME\` (Windows 10/11 x64, per user) |
| Installer SHA-256 | \`$setup_sha256\` |
| Build run | $server/$repo/actions/runs/$installer_run |

> [!WARNING]
> **The installer is not code-signed.** Windows SmartScreen and your browser will warn you before it runs. Check the SHA-256 first, and run it only if it matches. The app does not update itself: download the latest build again to update.

**Check the download** in PowerShell, in the folder you saved it to:

\`\`\`powershell
Get-FileHash -Algorithm SHA256 .\\$SETUP_NAME
\`\`\`

The hash must equal the one above and the line for \`$SETUP_NAME\` in \`SHA256SUMS\`. \`build-info.json\` records the commit, tool versions and CI run the installer was built from.

\`$SCREENSHOT_NAME\` shows the app's **Both sides** view, captured in CI from this build's renderer with generic example data. No model was called.

You need your own [OpenRouter](https://openrouter.ai/keys) API key for building wikis and debating; enter it in the app under **Settings**. Setup and known limits are in the [README]($server/$repo#desktop-app-windows).

To retire this channel, delete this release and its \`$TAG\` tag; the next green \`master\` build creates it again unless \`.github/workflows/latest-build.yml\` is removed or disabled first.
EOF

summary "### Latest build for \`$short\`" "" \
  "- Installer: \`$SETUP_NAME\`, SHA-256 \`$setup_sha256\`" \
  "- From Windows installer run $installer_run; all of ${REQUIRED_WORKFLOWS[*]} succeeded" \
  "- Release title: $title"
output ready true
output title "$title"

if ! $publish; then
  summary "- **Dry run:** nothing was published. Staged files are in \`$out\`."
  exit 0
fi

# 4. Publish: never replace the release with an older commit.
# The commit the tag points at, or empty when there is no tag yet (first
# publish, or after the channel was retired). On an error `gh api` prints the
# error body on stdout, so only a successful lookup gives a SHA, and only a 404
# means "no tag".
current=""
if ref="$(gh api "repos/$repo/git/ref/tags/$TAG" 2>/dev/null)"; then
  current="$(jq -r '.object.sha // empty' <<< "$ref")"
  [[ "$current" =~ ^[0-9a-f]{40}$ ]] || { echo "Unexpected answer reading the $TAG tag" >&2; exit 1; }
elif [[ "$(jq -r '.status // empty' <<< "$ref" 2> /dev/null)" != 404 ]]; then
  echo "Could not read the $TAG tag" >&2
  exit 1
fi
if [[ -n "$current" && "$current" != "$sha" ]]; then
  relation="$(gh api "repos/$repo/compare/$sha...$current" --jq .status)"
  # "ahead": the published commit is a descendant of this one, so it is newer.
  if [[ "$relation" == ahead ]]; then
    stop "The release already has \`${current:0:12}\`, which is newer than \`$short\`."
  fi
fi

assets=("$out/$SETUP_NAME" "$out/SHA256SUMS" "$out/build-info.json" "$out/$SCREENSHOT_NAME")
if gh release view "$TAG" --repo "$repo" > /dev/null 2>&1; then
  # Move the tag to this commit (a tag, not a branch), then refresh the release.
  gh api --method PATCH "repos/$repo/git/refs/tags/$TAG" -f sha="$sha" -F force=true > /dev/null
  gh release edit "$TAG" --repo "$repo" --title "$title" --notes-file "$out/release-notes.md" \
    --draft=false --prerelease=false --latest
  gh release upload "$TAG" --repo "$repo" --clobber "${assets[@]}"
else
  gh release create "$TAG" --repo "$repo" --target "$sha" --title "$title" \
    --notes-file "$out/release-notes.md" --latest "${assets[@]}"
fi
summary "- **Published** release \`$TAG\` at \`$short\`: $server/$repo/releases/tag/$TAG"
