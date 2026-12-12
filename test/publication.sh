#!/usr/bin/env bash
# Test the real staging / promotion scripts with offline Docker and GitHub
# command doubles. No package write token, Docker socket or live package.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GITHUB_OUTPUT="$tmp/output" GITHUB_STEP_SUMMARY="$tmp/summary" GITHUB_RUN_ID=1234 GITHUB_RUN_ATTEMPT=1
export GITHUB_REPOSITORY_OWNER=TestOwner GITHUB_REPOSITORY=TestOwner/cbzxl VERSION=6.0.0
export GITHUB_SHA=1234567890123456789012345678901234567890
export calls="$tmp/calls" registry="$tmp/registry"
mkdir "$registry"
export X86="sha256:$(printf '1%.0s' {1..64})" ARM="sha256:$(printf '2%.0s' {1..64})"
export APP_DIGEST="sha256:$(printf '3%.0s' {1..64})" MIGRATOR_DIGEST="sha256:$(printf '4%.0s' {1..64})"
export GITHUB_REF=refs/tags/v6.0.0 GITHUB_REF_PROTECTED=true
export GITHUB_EVENT_PATH="$tmp/event.json" traffic="$tmp/traffic"
echo '{"action":"published","release":{"tag_name":"v6.0.0","draft":false,"prerelease":false}}' > "$GITHUB_EVENT_PATH"
export GITHUB_EVENT_NAME=release GITHUB_REF_NAME=v6.0.0 STABLE=true IMMUTABLE=6.0.0 PROMOTE_MAJOR=""
cat > "$tmp/docker" <<'STUB'
#!/usr/bin/env bash
set -eu
echo "docker $*" >> "$traffic"
case "$1 $2" in
  "load -i"|"tag "*|"push "*) exit 0 ;;
  "image inspect")
    jq -n --arg architecture "${3##*-}" --arg id "$3" \
       '[{Id:$id,Architecture:$architecture,Os:"linux",Config:{
         User:"node", Labels:{"org.opencontainers.image.revision":env.GITHUB_SHA,
         "org.opencontainers.image.source":("https://github.com/"+env.GITHUB_REPOSITORY),
         "org.opencontainers.image.version":env.VERSION}}}]'
    exit 0 ;;
  "buildx imagetools") ;;
  *) exit 2 ;;
esac
if [[ "$3" == create ]]; then
  echo "$5" >> "$calls"
  if [[ "${FAIL_TAG:-}" == "${5##*/}" && "${6#*@}" == "$MIGRATOR_DIGEST" ]]; then
    case "${FAIL_PHASE:-before}" in
      after) echo "$MIGRATOR_DIGEST" > "$registry/${5##*/}" ;;
      concurrent) echo "$OTHER" > "$registry/cbzxl:main" ;;
    esac
    exit 1
  fi
  # Stage assembles an index from two platforms. Promotion copies one digest.
  if [[ $# == 6 ]]; then
    echo "${6#*@}" > "$registry/${5##*/}"
  elif [[ "$5" == *cbzxl-migrate:* ]]; then
    echo "$MIGRATOR_DIGEST" > "$registry/${5##*/}"
  else
    echo "$APP_DIGEST" > "$registry/${5##*/}"
  fi
  exit 0
fi
[[ "$3" == inspect ]]
if [[ "$4" == --raw ]]; then
  jq -n '{manifests:[
    {digest:env.X86, platform:{architecture:"amd64",os:"linux"}},
    {digest:env.ARM, platform:{architecture:"arm64",os:"linux"}}]}'
elif [[ "$4" == *-amd64 ]]; then echo "$X86"
elif [[ "$4" == *-arm64 ]]; then echo "$ARM"
elif [[ "$4" == *"-migrate:$IMMUTABLE" && -n "${COLLISION:-}" ]]; then echo "$ARM"
elif [[ "$4" == *"-migrate:$IMMUTABLE" && -n "${LOOKUP_ERROR:-}" ]]; then
  echo "$LOOKUP_ERROR" >&2
  exit 1
elif [[ -f "$registry/${4##*/}" ]]; then cat "$registry/${4##*/}"
else
  echo "ERROR: $4: not found" >&2
  exit 1
fi
STUB
cat > "$tmp/gh" <<'STUB'
#!/usr/bin/env bash
echo "gh $*" >> "$traffic"
if [[ "$2" == */releases/latest ]]; then echo "${LATEST_RELEASE:-$GITHUB_REF_NAME}"; else echo "${HEAD_SHA:-$GITHUB_SHA}"; fi
STUB
chmod +x "$tmp/docker" "$tmp/gh"
export PATH="$tmp:$PATH"

# Reject ineligible events before even inspecting an immutable registry tag.
expect_refusal() {
  : > "$traffic"
  if bash scripts/promote-images.sh >"$tmp/log" 2>&1; then
    echo "Unexpected promotion for $GITHUB_EVENT_NAME $GITHUB_REF" >&2
    exit 1
  fi
  test ! -s "$traffic"
}
for ref in refs/heads/dev refs/heads/dev/fix refs/heads/develop refs/heads/feature refs/tags/v6.0.0; do
  GITHUB_EVENT_NAME=push GITHUB_REF="$ref" GITHUB_REF_NAME="${ref#refs/*/}" IMMUTABLE="sha-$GITHUB_SHA" expect_refusal
done
for event in pull_request pull_request_target workflow_dispatch schedule; do
  GITHUB_EVENT_NAME="$event" GITHUB_REF=refs/heads/main GITHUB_REF_NAME=main IMMUTABLE="sha-$GITHUB_SHA" expect_refusal
done
GITHUB_EVENT_NAME=push GITHUB_REF=refs/heads/main GITHUB_REF_NAME=main IMMUTABLE=dev expect_refusal
GITHUB_REF=refs/heads/dev expect_refusal
jq '.action = "edited"' "$GITHUB_EVENT_PATH" > "$tmp/edited.json"
GITHUB_EVENT_PATH="$tmp/edited.json" expect_refusal
jq '.release.draft = true' "$GITHUB_EVENT_PATH" > "$tmp/draft.json"
GITHUB_EVENT_PATH="$tmp/draft.json" expect_refusal
STABLE=false expect_refusal
IMMUTABLE=dev expect_refusal
for arch in amd64 arm64; do
  dir="$tmp/images-$arch"
  mkdir "$dir"
  for product in cbzxl cbzxl-migrate; do
    echo "$product:ci-$arch" > "$dir/$product.id"
    echo "$arch" > "$dir/$product.tar"
    (cd "$dir" && shasum -a 256 "$product.tar" "$product.id" > "$product.sha256")
  done
done
bash scripts/stage-images.sh "$tmp"
grep -Fxq "app=$APP_DIGEST" "$GITHUB_OUTPUT"
grep -Fxq "migrator=$MIGRATOR_DIGEST" "$GITHUB_OUTPUT"
echo change >> "$tmp/images-amd64/cbzxl.tar"
if bash scripts/stage-images.sh "$tmp" >/dev/null 2>&1; then exit 1; fi
: > "$calls"
if COLLISION=yes bash scripts/promote-images.sh >/dev/null 2>&1; then exit 1; fi
test ! -s "$calls"
for failure in \
  "failed to load child test@$ARM: not found" \
  "ERROR: ghcr.io/testowner/cbzxl-migrate:$IMMUTABLE: child $ARM: not found" \
  "ERROR: ghcr.io/testowner/cbzxl:$IMMUTABLE: not found" \
  "registry service not found" "manifest unknown" "MANIFEST_UNKNOWN" "HTTP 503"; do
  if LOOKUP_ERROR="$failure" bash scripts/promote-images.sh >/dev/null 2>&1; then
    echo "Ambiguous lookup did not stop promotion: $failure" >&2
    exit 1
  fi
  if [[ -s "$calls" ]]; then
    echo "Promotion made writes during a failed lookup: $failure" >&2
    exit 1
  fi
done
bash scripts/promote-images.sh
# A retry can verify an identical immutable pair without rewriting it.
bash scripts/promote-images.sh
test "$(wc -l < "$calls")" -eq 2
grep -Fxq "ghcr.io/testowner/cbzxl:6.0.0" "$calls"
grep -Fxq "ghcr.io/testowner/cbzxl-migrate:6.0.0" "$calls"
PROMOTE_MAJOR=6 bash scripts/promote-images.sh
test "$(grep -c ':latest$' "$calls")" -eq 2
test "$(grep -c ':stable$' "$calls")" -eq 2
# A prerelease receives only the numeric version even with major opt-in.
jq '.release.tag_name="6.0.1-rc.1" | .release.prerelease=true' "$GITHUB_EVENT_PATH" > "$tmp/prerelease.json"
: > "$calls"
GITHUB_EVENT_PATH="$tmp/prerelease.json" GITHUB_REF=refs/tags/6.0.1-rc.1 GITHUB_REF_NAME=6.0.1-rc.1 \
  STABLE=false IMMUTABLE=6.0.1-rc.1 PROMOTE_MAJOR=6 bash scripts/promote-images.sh
test "$(wc -l < "$calls")" -eq 2
test "$(grep -Fc ':6.0.1-rc.1' "$calls")" -eq 2

export GITHUB_EVENT_NAME=push GITHUB_REF=refs/heads/main GITHUB_REF_NAME=main IMMUTABLE="sha-$GITHUB_SHA"
HEAD_SHA=newer bash scripts/promote-images.sh
if grep -q ':main$' "$calls"; then exit 1; fi
bash scripts/promote-images.sh
test "$(grep -c ':main$' "$calls")" -eq 2
for product in cbzxl cbzxl-migrate; do
  grep -Fxq "ghcr.io/testowner/$product:sha-$GITHUB_SHA" "$calls"
  grep -Fxq "ghcr.io/testowner/$product:main" "$calls"
done
# Seed a previously published pair. A failed request can either leave the
# server unchanged or lose the response after the remote write succeeded.
seed_pair() {
  echo "$X86" > "$registry/cbzxl:$1"
  echo "$ARM" > "$registry/cbzxl-migrate:$1"
}
check_previous() {
  test "$(cat "$registry/cbzxl:$1")" = "$X86"
  test "$(cat "$registry/cbzxl-migrate:$1")" = "$ARM"
}
expect_failure() {
  if bash scripts/promote-images.sh >"$tmp/log" 2>&1; then
    echo "Unexpected success from promotion" >&2
    exit 1
  fi
}
for phase in before after; do
  seed_pair main
  FAIL_TAG=cbzxl-migrate:main FAIL_PHASE="$phase" expect_failure
  check_previous main
  : > "$calls"
  HEAD_SHA=newer bash scripts/promote-images.sh
  test ! -s "$calls"
done

# A stale retry must also fail when both names exist but just one was advanced.
echo "$APP_DIGEST" > "$registry/cbzxl:main"
HEAD_SHA=newer expect_failure
grep -q "incomplete alias set" "$tmp/log"
test ! -s "$calls"
seed_pair main

# A concurrent publisher won the race. Rollback must preserve their write.
export OTHER="sha256:$(printf '5%.0s' {1..64})"
FAIL_TAG=cbzxl-migrate:main FAIL_PHASE=concurrent expect_failure
test "$(cat "$registry/cbzxl:main")" = "$OTHER"

# No old tag exists to restore on the very first promotion. A stale retry
# must flag the split pair. A current retry can fill just the missing half.
rm "$registry/cbzxl:main" "$registry/cbzxl-migrate:main"
FAIL_TAG=cbzxl-migrate:main expect_failure
grep -q "Cannot safely restore" "$tmp/log"
test "$(cat "$registry/cbzxl:main")" = "$APP_DIGEST"
test ! -e "$registry/cbzxl-migrate:main"
: > "$calls"
HEAD_SHA=newer expect_failure
test ! -s "$calls"
bash scripts/promote-images.sh
test "$(cat "$calls")" = "ghcr.io/testowner/cbzxl-migrate:main"

# Release aliases move together. Roll back all four on the last write and
# refuse a stale retry of a previously interrupted release.
export GITHUB_EVENT_NAME=release GITHUB_REF=refs/tags/v6.0.0 GITHUB_REF_NAME=v6.0.0 IMMUTABLE=6.0.0 PROMOTE_MAJOR=6
seed_pair stable
seed_pair latest
FAIL_TAG=cbzxl-migrate:latest FAIL_PHASE=after expect_failure
check_previous stable
check_previous latest
for tag in stable latest; do
  echo "$APP_DIGEST" > "$registry/cbzxl:$tag"
  : > "$calls"
  LATEST_RELEASE=v6.0.1 expect_failure
  test ! -s "$calls"
  seed_pair "$tag"
done
if grep -Eq ':dev( |$)' "$traffic"; then
  echo "Unexpected development alias in publication commands" >&2
  exit 1
fi
echo "Verified trusted main and release publication, immutable tags, stale-pair detection and rollback."
