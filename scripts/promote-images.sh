#!/usr/bin/env bash
# Promote only the two indexes that passed anonymous, native pull tests.
set -euo pipefail
: "${IMMUTABLE:?}" "${APP_DIGEST:?}" "${MIGRATOR_DIGEST:?}"
# Validate the event before reading or assigning even an immutable tag.
eligible_event() {
  case "$GITHUB_EVENT_NAME" in
    push)
      [[ "$GITHUB_REF" == refs/heads/main && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ &&
         "$IMMUTABLE" == "sha-$GITHUB_SHA" ]]
      ;;
    release)
      [[ "$GITHUB_REF" == "refs/tags/$GITHUB_REF_NAME" &&
         "$IMMUTABLE" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ &&
         ( "$GITHUB_REF_NAME" == "$IMMUTABLE" || "$GITHUB_REF_NAME" == "v$IMMUTABLE" ) ]] || return 1
      jq -e --arg tag "$GITHUB_REF_NAME" --arg stable "$STABLE" '
        .action == "published" and .release.draft == false and .release.tag_name == $tag and
        .release.prerelease == ($tag | contains("-")) and
        ((.release.prerelease == false and $stable == "true") or
         (.release.prerelease == true and $stable == "false"))
      ' "$GITHUB_EVENT_PATH" >/dev/null
      ;;
    *) return 1 ;;
  esac
}
if ! eligible_event; then
  echo "::error::Only pushes to main and matching published releases can promote images." >&2
  exit 1
fi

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

verify_tag() {
  local ref=$1 expected=$2 actual
  actual=$(read_tag "$ref")
  if [[ "$actual" != "$expected" ]]; then
    echo "::error::$ref changed unexpectedly (expected $expected, found $actual)" >&2
    exit 1
  fi
}

# Immutable tags are write-once. A retry can complete an interrupted pair.
for i in 0 1; do
  ref="${images[i]}:$IMMUTABLE"
  prior[i]=$(read_tag "$ref")
  if [[ "${prior[i]}" != missing && "${prior[i]}" != "${digests[i]}" ]]; then
    echo "::error::Refusing to overwrite $ref (${prior[i]})" >&2
    exit 1
  fi
done
for i in 0 1; do
  ref="${images[i]}:$IMMUTABLE"
  if [[ "${prior[i]}" == missing ]]; then
    verify_tag "$ref" missing
    docker buildx imagetools create -t "$ref" "${images[i]}@${digests[i]}"
  fi
  verify_tag "$ref" "${digests[i]}"
  echo "$ref → ${digests[i]}" >> "$GITHUB_STEP_SUMMARY"
done

if [[ $GITHUB_EVENT_NAME == push ]]; then
  tags=(main)
  eligible=$GITHUB_SHA
  lookup=("repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)
elif [[ $STABLE == true && $PROMOTE_MAJOR == "${IMMUTABLE%%.*}" ]]; then
  tags=(stable latest)
  eligible=$GITHUB_REF_NAME
  lookup=("repos/$GITHUB_REPOSITORY/releases/latest" --jq .tag_name)
else
  exit 0
fi

# Snapshot all moving aliases before the first write, including both release
# names. This job is serialized with every other publisher in the workflow.
count=0
matched=0
missing=0
for tag in "${tags[@]}"; do
  for i in 0 1; do
    refs[count]="${images[i]}:$tag"
    desired[count]=${digests[i]}
    prior[count]=$(read_tag "${refs[count]}")
    if [[ "${prior[count]}" == "${desired[count]}" ]]; then matched=$((matched + 1)); fi
    if [[ "${prior[count]}" == missing ]]; then missing=$((missing + 1)); fi
    count=$((count + 1))
  done
done

current=$(gh api "${lookup[@]}")
[[ -n "$current" ]]
if [[ "$current" != "$eligible" ]]; then
  if (( (matched > 0 && matched < count) || (missing > 0 && missing < count) )); then
    echo "::error::Stale promotion found an incomplete alias set. Verify both images before retrying." >&2
    exit 1
  fi
  echo "::notice::Stale promotion. Leaving ${tags[*]} unchanged."
  exit 0
fi

# GHCR has no multi-tag transaction. On failure, only restore a tag if the
# registry still shows our digest. Deleting a manifest to undo a newly created
# alias would also risk other references, including the immutable release.
last=-1
rollback() {
  local status=$? j ref actual old
  trap - EXIT
  set +e
  for ((j=last; j>=0; j--)); do
    ref=${refs[j]}
    old=${prior[j]}
    [[ "$old" == "${desired[j]}" ]] && continue
    if ! actual=$(read_tag "$ref"); then
      echo "::error::Check $ref manually. Its previous value was $old." >&2
      continue
    fi
    [[ "$actual" == "$old" ]] && continue
    if [[ "$actual" != "${desired[j]}" || "$old" == missing ]]; then
      echo "::error::Cannot safely restore $ref (previous $old, now $actual). Verify the alias pair." >&2
    elif docker buildx imagetools create -t "$ref" "${ref%:*}@$old" &&
         actual=$(read_tag "$ref") && [[ "$actual" == "$old" ]]; then
      echo "::warning::Restored $ref to $old" >&2
    else
      echo "::error::Rollback of $ref to $old failed. Verify the alias pair." >&2
    fi
  done
  exit "$status"
}
trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for ((i=0; i<count; i++)); do
  ref=${refs[i]}
  if [[ "${prior[i]}" != "${desired[i]}" ]]; then
    verify_tag "$ref" "${prior[i]}"
    last=$i
    docker buildx imagetools create -t "$ref" "${ref%:*}@${desired[i]}"
    verify_tag "$ref" "${desired[i]}"
  fi
done
for ((i=0; i<count; i++)); do
  verify_tag "${refs[i]}" "${desired[i]}"
done
trap - EXIT INT TERM
for ((i=0; i<count; i++)); do
  echo "${refs[i]} → ${desired[i]}" >> "$GITHUB_STEP_SUMMARY"
done
