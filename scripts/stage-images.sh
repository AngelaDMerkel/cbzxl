#!/usr/bin/env bash
# Only the protected publisher can write packages. No image is run here.
set -euo pipefail
: "${GITHUB_SHA:?}" "${VERSION:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}"
owner=$(printf '%s' "$GITHUB_REPOSITORY_OWNER" | tr '[:upper:]' '[:lower:]')
root=${1:?expected artifact directory}
digest() {
  docker buildx imagetools inspect "$1" --format '{{.Manifest.Digest}}'
}
for product in cbzxl cbzxl-migrate; do
  image="ghcr.io/$owner/$product"
  build="$image:build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
  refs=()
  for arch in amd64 arm64; do
    dir="$root/images-$arch"
    (cd "$dir" && shasum -a 256 -c "$product.sha256")
    docker load -i "$dir/$product.tar"
    local_image="$product:ci-$arch"
    docker image inspect "$local_image" | jq -e \
      --arg id "$(cat "$dir/$product.id")" --arg arch "$arch" --arg revision "$GITHUB_SHA" \
      --arg source "https://github.com/$GITHUB_REPOSITORY" --arg version "$VERSION" \
      '.[0] | .Id == $id and .Architecture == $arch and .Os == "linux" and
       .Config.User == "node" and
       .Config.Labels["org.opencontainers.image.source"] == $source and
       .Config.Labels["org.opencontainers.image.version"] == $version and
       .Config.Labels["org.opencontainers.image.revision"] == $revision'
    platform="$build-$arch"
    docker tag "$local_image" "$platform"
    docker push "$platform"
    hash=$(digest "$platform")
    [[ "$hash" =~ ^sha256:[0-9a-f]{64}$ ]]
    refs+=("$image@$hash")
  done
  docker buildx imagetools create -t "$build" "${refs[@]}"
  index=$(digest "$build")
  [[ "$index" =~ ^sha256:[0-9a-f]{64}$ ]]
  docker buildx imagetools inspect --raw "$image@$index" | jq -e \
    --arg x86 "${refs[0]#*@}" --arg arm "${refs[1]#*@}" \
    '(.manifests | length) == 2 and
     any(.manifests[]; .platform.os == "linux" and .platform.architecture == "amd64" and .digest == $x86) and
     any(.manifests[]; .platform.os == "linux" and .platform.architecture == "arm64" and .digest == $arm)'
  key=app
  if [[ $product == cbzxl-migrate ]]; then key=migrator; fi
  echo "$key=$index" >> "$GITHUB_OUTPUT"
  echo "$product tested index $image@$index" >> "$GITHUB_STEP_SUMMARY"
done
