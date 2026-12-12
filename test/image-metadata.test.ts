import { test } from "node:test";
import assert from "node:assert/strict";
import { imageMetadata } from "../scripts/image-metadata.ts";

test("only main pushes and matching published releases get immutable tags", () => {
  const sha = "1".repeat(40);
  for (const event of ["pull_request", "workflow_dispatch", "schedule"])
    assert.equal(
      imageMetadata("6.0.0", sha, event, "refs/heads/main").immutable,
      "",
    );
  assert.equal(
    imageMetadata("6.0.0", sha, "push", "refs/heads/main").immutable,
    "sha-" + sha,
  );
  assert.equal(
    imageMetadata("6.0.0", sha, "push", "refs/heads/topic").immutable,
    "",
  );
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
