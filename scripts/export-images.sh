#!/usr/bin/env bash
# Export the smoke-tested images, recording the config IDs independently
# from the archive hashes. Scan files, without mounting the Docker socket.
set -euo pipefail
out=${1:?expected output directory}
arch=${2:?expected native architecture}
scanner=aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
mkdir -p "$out/images" "$out/reports" "$out/db"
scan() {
  docker run --rm --user "$(id -u):$(id -g)" --cap-drop ALL \
    -v "$out/images:/images:ro" -v "$out/reports:/reports" -v "$out/db:/db" \
    -e TRIVY_CACHE_DIR=/db "$scanner" "$@"
}
for product in cbzxl cbzxl-migrate; do
  ref="$product:ci-$arch"
  test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$ref")" = "linux/$arch"
  docker image inspect --format '{{.Id}}' "$ref" > "$out/images/$product.id"
  docker save -o "$out/images/$product.tar" "$ref"
  (cd "$out/images" && shasum -a 256 "$product.tar" "$product.id" > "$product.sha256")
  scan image --input "/images/$product.tar" --scanners vuln --list-all-pkgs --no-progress \
    --format json --output "/reports/$product.json"
  scan convert --format cyclonedx --output "/reports/$product.cdx.json" "/reports/$product.json"
  jq -e '.components | length > 0' "$out/reports/$product.cdx.json" >/dev/null
  # Keep every advisory in the report. Block fixed high and critical findings
  # and make distribution findings awaiting fixes visible in the job log.
  jq -r '.Results[].Vulnerabilities[]? |
    select(.Severity == "HIGH" or .Severity == "CRITICAL") |
    [.Severity,.PkgName,.VulnerabilityID,(.FixedVersion // "no fix listed")] | @tsv' \
    "$out/reports/$product.json"
  jq -e '[.Results[].Vulnerabilities[]? |
    select((.Severity == "HIGH" or .Severity == "CRITICAL") and ((.FixedVersion // "") != ""))]
    | length == 0' "$out/reports/$product.json"
done
