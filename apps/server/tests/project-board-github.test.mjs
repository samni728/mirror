import assert from "node:assert/strict";
import { test } from "node:test";

const { readGitHubBranch } = await import("../dist/project-board-github.js");

test.describe("Mirror project board GitHub evidence", () => {
test("compares real refs and leaves an unavailable branch unverified", async () => {
  const sha = "a".repeat(40);
  const requested = [];
  const resolution = async (repo, branch) => { requested.push([repo, branch]); return sha; };
  const saved = { repository: "https://github.com/samni728/mirror.git", branch: "feat/nexusdock-workbench-mvp", localCommit: sha };
  assert.equal((await readGitHubBranch(saved, resolution)).state, "synced");
  assert.deepEqual(requested, [["samni728/mirror", saved.branch]]);
  assert.equal((await readGitHubBranch(saved, async () => undefined)).state, "unverified");
  assert.equal((await readGitHubBranch({ ...saved, localCommit: "b".repeat(40) }, resolution)).state, "different");
  assert.equal((await readGitHubBranch({ ...saved, repository: "https://example.com/samni728/mirror" }, resolution)).state, "unverified");
  assert.equal(requested.length, 2);
});
});
