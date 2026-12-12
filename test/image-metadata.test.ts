import { test } from "node:test";
import assert from "node:assert/strict";
import { imageMetadata } from "../scripts/image-metadata.ts";

test("only main pushes and matching published releases get immutable tags", () => {
  const sha = "1".repeat(40);
  const checksOnly = { version: "", immutable: "", stable: false };
  for (const [event, ref] of [
    ["pull_request", "refs/pull/5/merge"],
    ["pull_request", "refs/heads/main"],
    ["workflow_dispatch", "refs/heads/main"],
    ["workflow_dispatch", "refs/heads/topic"],
    ["schedule", "refs/heads/main"],
    ["push", "refs/heads/topic"],
    ["push", "refs/tags/v6.0.0"],
  ] as const) {
    assert.deepEqual(imageMetadata("6.0.0", sha, event, ref), checksOnly);
  }
  assert.deepEqual(imageMetadata("6.0.0", sha, "push", "refs/heads/main"), {
    version: "6.0.0-main." + sha,
    immutable: "sha-" + sha,
    stable: false,
  });
  const publish = (
    version: string,
    tag: string,
    prerelease = false,
    draft = false,
  ) =>
    imageMetadata(version, sha, "release", "refs/tags/" + tag, {
      tag_name: tag,
      prerelease,
      draft,
    });
  assert.equal(publish("6.0.0", "v6.0.0").stable, true);
  assert.equal(publish("6.0.0-rc.1", "6.0.0-rc.1", true).stable, false);
  assert.throws(() => publish("6.0.0", "v5.2.0"));
  assert.throws(() => publish("6.0.0", "v6.0.0", true));
  assert.throws(() => publish("6.0.0-rc.1", "6.0.0-rc.1"));
  assert.throws(() => publish("6.0.0", "6.0.0", false, true));
  assert.throws(() => publish("6.0.0+build", "6.0.0+build"));
});
