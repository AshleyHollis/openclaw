import { describe, expect, it } from "vitest";
import { resolveGitHubRepositoryTarget } from "./github-repository-target.js";

const push = { owner: "AshleyHollis", repo: "openclaw" };

function forkResponse() {
  return {
    fork: true,
    default_branch: "main",
    parent: {
      name: "openclaw",
      default_branch: "main",
      owner: { login: "openclaw" },
    },
  };
}

describe("resolveGitHubRepositoryTarget", () => {
  it("keeps a user's own fork as the pull-request target", () => {
    expect(resolveGitHubRepositoryTarget(forkResponse(), push, { publisherLogin: "AshleyHollis" })).toEqual({
      fork: true,
      push,
      pullRequest: { ...push, defaultBranch: "main" },
    });
  });

  it("targets the parent for a third-party fork", () => {
    expect(resolveGitHubRepositoryTarget(forkResponse(), push, { publisherLogin: "another-user" })).toEqual({
      fork: true,
      push,
      pullRequest: { owner: "openclaw", repo: "openclaw", defaultBranch: "main" },
    });
  });

  it("keeps a non-fork repository as its own target", () => {
    expect(
      resolveGitHubRepositoryTarget({ fork: false, default_branch: "main" }, push, {
        publisherLogin: "AshleyHollis",
      }),
    ).toEqual({ fork: false, push, pullRequest: { ...push, defaultBranch: "main" } });
  });
});
