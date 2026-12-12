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
export GITHUB_EVENT_NAME=release GITHUB_REF_NAME=v6.0.0 STABLE=true IMMUTABLE=6.0.0 PROMOTE_MAJOR=""
cat > "$tmp/docker" <<'STUB'
#!/usr/bin/env bash
set -eu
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
if [[ "$2" == */releases/latest ]]; then echo "$GITHUB_REF_NAME"; else echo "${HEAD_SHA:-$GITHUB_SHA}"; fi
STUB
chmod +x "$tmp/docker" "$tmp/gh"
export PATH="$tmp:$PATH"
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
export GITHUB_EVENT_NAME=push IMMUTABLE="sha-$GITHUB_SHA"
HEAD_SHA=newer bash scripts/promote-images.sh
if grep -q ':dev$' "$calls"; then exit 1; fi
bash scripts/promote-images.sh
test "$(grep -c ':dev$' "$calls")" -eq 2
echo "Verified separate indexes, archive checksums, tag immutability, opt-in stable aliases and stale-run guard."
