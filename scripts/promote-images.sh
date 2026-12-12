#!/usr/bin/env bash
# Promote only the two indexes that passed anonymous, native pull tests.
set -euo pipefail
: "${IMMUTABLE:?}" "${APP_DIGEST:?}" "${MIGRATOR_DIGEST:?}"
owner=$(printf '%s' "$GITHUB_REPOSITORY_OWNER" | tr '[:upper:]' '[:lower:]')
images=("ghcr.io/$owner/cbzxl" "ghcr.io/$owner/cbzxl-migrate")
digests=("$APP_DIGEST" "$MIGRATOR_DIGEST")
for digest in "${digests[@]}"; do
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
done

# Only an exact, top-level absence for the requested reference allows a new
# immutable tag. Missing children, registry failures and other diagnostics stop
# publication, even if a line somewhere in the response contains "not found".
read_tag() {
  local ref=$1 result
  if result=$(docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' 2>&1); then
    if [[ "$result" =~ ^sha256:[0-9a-f]{64}$ ]]; then
      echo "$result"
      return 0
    fi
  elif [[ "$result" == "ERROR: $ref: not found" || "$result" == "$ref: not found" ]]; then
    echo missing
    return 0
  fi
  echo "::error::Cannot resolve $ref reliably" >&2
  return 1
}

tag_pair() {
  local tag=$1 i ref actual
  local -a prior
  for i in 0 1; do
    ref="${images[i]}:$tag"
    prior[i]=$(read_tag "$ref")
    if [[ "$tag" == "$IMMUTABLE" && "${prior[i]}" != missing && "${prior[i]}" != "${digests[i]}" ]]; then
      echo "::error::Refusing to overwrite $ref (${prior[i]})" >&2
      exit 1
    fi
  done
  for i in 0 1; do
    ref="${images[i]}:$tag"
    if [[ "${prior[i]}" != "${digests[i]}" ]]; then
      docker buildx imagetools create -t "$ref" "${images[i]}@${digests[i]}"
    fi
    actual=$(read_tag "$ref")
    test "$actual" = "${digests[i]}"
    echo "$ref → $actual" >> "$GITHUB_STEP_SUMMARY"
  done
}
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
