import { readFileSync, appendFileSync } from "node:fs";

export function imageMetadata(
  version: string,
  revision: string,
  event: string,
  ref: string,
  release?: { tag_name: string; draft: boolean; prerelease: boolean },
) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid Git revision");
  if (
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(
      version,
    ) ||
    version.length > 126
  )
    throw new Error("Invalid package version for registry");
  if (event === "release") {
    if (
      !release ||
      release.draft ||
      ![version, "v" + version].includes(release.tag_name) ||
      ref !== "refs/tags/" + release.tag_name ||
      release.prerelease !== version.includes("-")
    )
      throw new Error(
        "Published release tag and prerelease status must match package.json",
      );
    return { version, immutable: version, stable: !release.prerelease };
  }
  if (event === "push" && ref === "refs/heads/main")
    return {
      version: version + "-main." + revision,
      immutable: "sha-" + revision,
      stable: false,
    };
  return { version: "", immutable: "", stable: false };
}

if (import.meta.main) {
  const env = process.env;
  const input = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
  const metadata = imageMetadata(
    JSON.parse(readFileSync("package.json", "utf8")).version,
    env.GITHUB_SHA!,
    env.GITHUB_EVENT_NAME!,
    env.GITHUB_REF!,
    input.release,
  );
  for (const [key, value] of Object.entries(metadata))
    appendFileSync(env.GITHUB_OUTPUT!, key + "=" + value + "\n");
}
