#!/usr/bin/env bash
# Rebuild from the exact release archives so older versions remain installable.
set -euo pipefail
site=${1:?Provide a new output directory}
repo=${GITHUB_REPOSITORY:-xdubois/infomaniak-mcp-bridge}
mkdir "$site"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

gh api --paginate "repos/$repo/releases?per_page=100" \
  --jq '.[] | select(.draft == false and .prerelease == false) | .tag_name' |
  grep -Ex 'helm-v[0-9]+\.[0-9]+\.[0-9]+' | sort -V > "$tmp/tags"
if [[ ${GITHUB_REF_TYPE:-} == tag ]]; then
  grep -Fxq "$GITHUB_REF_NAME" "$tmp/tags" || { echo "Missing release $GITHUB_REF_NAME" >&2; exit 1; }
fi

merge=()
while read -r tag; do
  archive="infomaniak-mcp-bridge-${tag#helm-v}.tgz"
  url="https://github.com/$repo/releases/download/$tag"
  mkdir "$tmp/$tag"
  curl -fsSL --retry 3 "$url/$archive" -o "$tmp/$tag/$archive"
  checksum=$(curl -fsSL --retry 3 "$url/$archive.sha256")
  if [[ $(cd "$tmp/$tag" && sha256sum "$archive") != "$checksum" ]]; then
    echo "Checksum mismatch for $archive" >&2
    exit 1
  fi
  helm repo index "$tmp/$tag" --url "$url" "${merge[@]}"
  mv "$tmp/$tag/index.yaml" "$site/index.yaml"
  merge=(--merge "$site/index.yaml")
done < "$tmp/tags"
test -s "$site/index.yaml"
latest=$(tail -1 "$tmp/tags")
chart="$tmp/$latest/infomaniak-mcp-bridge-${latest#helm-v}.tgz"
helm show values "$chart" > "$site/values.yaml"
python3 "$(dirname "$0")/../deploy/helm-repo/render.py" "$chart" |
  sed -e 's|href="../helm/values.yaml"|href="values.yaml"|' \
      -e "s|href=\"../README.md|href=\"https://github.com/$repo/blob/$latest/deploy/README.md|" > "$site/index.html"
