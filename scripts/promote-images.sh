#!/usr/bin/env bash
# Promote only the two indexes that passed anonymous, native pull tests.
set -euo pipefail
: "${IMMUTABLE:?}" "${APP_DIGEST:?}" "${MIGRATOR_DIGEST:?}"
owner=$(printf '%s' "$GITHUB_REPOSITORY_OWNER" | tr '[:upper:]' '[:lower:]')
images=("ghcr.io/$owner/cbzxl" "ghcr.io/$owner/cbzxl-migrate")
digests=("$APP_DIGEST" "$MIGRATOR_DIGEST")
tag_pair() {
  local tag=$1 i image actual
  for i in 0 1; do
    image=${images[i]}
    docker buildx imagetools create -t "$image:$tag" "$image@${digests[i]}"
    actual=$(docker buildx imagetools inspect "$image:$tag" --format '{{.Manifest.Digest}}')
    test "$actual" = "${digests[i]}"
    echo "$image:$tag → $actual" >> "$GITHUB_STEP_SUMMARY"
  done
}
# Check both names before assigning either. Fail closed on registry errors.
for i in 0 1; do
  ref="${images[i]}:$IMMUTABLE"
  if result=$(docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' 2>&1); then
    if [[ "$result" != "${digests[i]}" ]]; then
      echo "::error::Refusing to overwrite $ref ($result)"
      exit 1
    fi
  elif ! grep -Eqi 'not found|manifest unknown|MANIFEST_UNKNOWN' <<< "$result"; then
    echo "$result" >&2
    exit 1
  fi
done
tag_pair "$IMMUTABLE"
if [[ $GITHUB_EVENT_NAME == push ]]; then
  head=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)
  if [[ "$head" == "$GITHUB_SHA" ]]; then tag_pair dev; fi
elif [[ $STABLE == true && $PROMOTE_MAJOR == "${IMMUTABLE%%.*}" ]]; then
  latest=$(gh api "repos/$GITHUB_REPOSITORY/releases/latest" --jq .tag_name)
  if [[ "$latest" == "$GITHUB_REF_NAME" ]]; then
    tag_pair stable
    tag_pair latest
  fi
fi
