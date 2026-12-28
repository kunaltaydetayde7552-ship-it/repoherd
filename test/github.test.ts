import { describe, expect, it, vi } from "vitest";
import { OctokitGitHub } from "../src/github.js";

function github(client: object) {
  return new OctokitGitHub(client as ConstructorParameters<typeof OctokitGitHub>[0], "o", "r");
}

describe("OctokitGitHub", () => {
  it("reads the default branch from the repository and rejects missing metadata", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: { default_branch: "master" } })
      .mockResolvedValueOnce({ data: {} });
    const reader = github({ rest: { repos: { get } } });
    expect(await reader.defaultBranch()).toBe("master");
    expect(get).toHaveBeenCalledWith({ owner: "o", repo: "r" });
    await expect(reader.defaultBranch()).rejects.toThrow(/default branch/);
  });

  const pull = {
    number: 7,
    isDraft: false,
    baseRefName: "stable",
    mergeable: "CONFLICTING",
    author: { __typename: "User" },
    labels: { nodes: [{ name: "bug" }], pageInfo: { hasNextPage: false } },
  };
  const page = (nodes: object[], endCursor: string | null = null) => ({
    repository: {
      url: "https://github.com/o/r",
      pullRequests: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
    },
  });

  it("reads all open PR pages with mergeability, without fetching each PR separately", async () => {
    const graphql = vi
      .fn()
      .mockResolvedValueOnce(page([pull, { ...pull, number: 8, isDraft: true, author: { __typename: "Bot" } }], "next"))
      .mockResolvedValueOnce(page([{ ...pull, number: 9, author: null, mergeable: "UNKNOWN" }]));
    const pulls = await github({ graphql }).openPullRequests();
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql).toHaveBeenNthCalledWith(1, expect.stringMatching(/states: \[OPEN\][\s\S]*mergeable/), {
      owner: "o",
      repo: "r",
      after: null,
    });
    expect(graphql).toHaveBeenNthCalledWith(2, expect.any(String), { owner: "o", repo: "r", after: "next" });
    expect(pulls).toMatchObject([
      {
        number: 7,
        baseRefName: "stable",
        repositoryUrl: "https://github.com/o/r",
        authorIsBot: false,
        labels: ["bug"],
        mergeable: "CONFLICTING",
      },
      { number: 8, isDraft: true, authorIsBot: true },
      { number: 9, mergeable: "UNKNOWN" },
    ]);
  });

  it("checks the full label list when GraphQL truncates it", async () => {
    const graphql = vi
      .fn()
      .mockResolvedValue(page([{ ...pull, labels: { nodes: [], pageInfo: { hasNextPage: true } } }]));
    const get = vi.fn().mockResolvedValue({ data: { labels: [{ name: "needs-rebase" }] } });
    expect(await github({ graphql, rest: { issues: { get } } }).openPullRequests()).toMatchObject([
      { labels: ["needs-rebase"] },
    ]);
    expect(get).toHaveBeenCalledWith({ owner: "o", repo: "r", issue_number: 7 });
  });

  it("aborts the scan if a page fails or the cursor stops advancing", async () => {
    const graphql = vi
      .fn()
      .mockResolvedValueOnce(page([pull], "next"))
      .mockRejectedValueOnce(new Error("read failed"));
    await expect(github({ graphql }).openPullRequests()).rejects.toThrow("read failed");
    graphql.mockResolvedValue(page([pull], "same"));
    await expect(github({ graphql }).openPullRequests()).rejects.toThrow(/cursor/);
  });
});

describe("stale PR reads", () => {
  const writer = {
    author: { __typename: "User", login: "bob" },
    state: "CHANGES_REQUESTED",
    submittedAt: "2026-01-01T00:00:00Z",
    commit: { oid: "abc" },
  };
  const page = (after: string | null, head = "abc") => ({
    repository: {
      pullRequest: {
        state: "OPEN",
        isDraft: false,
        headRefOid: head,
        author: { __typename: "User", login: "alice" },
        timelineItems: { nodes: [{ createdAt: "2025-12-01T00:00:00Z" }] },
        latestOpinionatedReviews: {
          nodes: after ? [] : [writer],
          pageInfo: { hasNextPage: !!after, endCursor: after },
        },
      },
    },
  });

  it("uses only writers' latest opinions across pages and reads the head and last force push", async () => {
    const graphql = vi.fn().mockResolvedValueOnce(page("next")).mockResolvedValueOnce(page(null));
    expect(await github({ graphql }).reviewState(48)).toEqual({
      author: "alice",
      head: "abc",
      forcePushedAt: "2025-12-01T00:00:00Z",
      opinions: [writer],
    });
    expect(graphql).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/latestOpinionatedReviews\([^)]*writersOnly: true/),
      { owner: "o", repo: "r", pr: 48, after: null },
    );
    expect(graphql).toHaveBeenNthCalledWith(2, expect.stringContaining("HEAD_REF_FORCE_PUSHED_EVENT"), {
      owner: "o",
      repo: "r",
      pr: 48,
      after: "next",
    });
  });

  it("ignores a PR changing under pagination and never uses a partial review list", async () => {
    const graphql = vi.fn().mockResolvedValueOnce(page("next")).mockResolvedValueOnce(page(null, "updated"));
    expect(await github({ graphql }).reviewState(48)).toBeNull();
    graphql.mockResolvedValueOnce(page("next")).mockRejectedValueOnce(new Error("page failed"));
    await expect(github({ graphql }).reviewState(48)).rejects.toThrow("page failed");
    graphql.mockResolvedValue(page("stuck"));
    await expect(github({ graphql }).reviewState(48)).rejects.toThrow(/cursor/);
  });

  it("reads the latest application of the requested label", async () => {
    const listEvents = vi.fn();
    const paginate = vi.fn().mockResolvedValue([
      { event: "labeled", label: { name: "Stale" }, created_at: "2026-01-02T00:00:00Z" },
      { event: "labeled", label: { name: "stale" }, created_at: "2026-01-01T00:00:00Z" },
      { event: "labeled", label: { name: "other" }, created_at: "2026-01-03T00:00:00Z" },
      { event: "unlabeled", label: { name: "stale" }, created_at: "2026-01-04T00:00:00Z" },
    ]);
    const reader = github({ rest: { issues: { listEvents } }, paginate });

    expect(await reader.lastLabelAppliedAt(48, "stale")).toBe(Date.parse("2026-01-02T00:00:00Z"));
    expect(paginate).toHaveBeenCalledWith(listEvents, { owner: "o", repo: "r", issue_number: 48, per_page: 100 });
    expect(await reader.lastLabelAppliedAt(48, "missing")).toBeNull();
  });

  it("includes inline replies, conversation and submitted reviews but excludes pending reviews", async () => {
    const user = { type: "User", login: "alice" };
    const rest = { issues: { listComments: vi.fn() }, pulls: { listReviewComments: vi.fn(), listReviews: vi.fn() } };
    const paginate = vi
      .fn()
      .mockResolvedValueOnce([{ user, created_at: "conversation" }])
      .mockResolvedValueOnce([{ user, created_at: "inline" }])
      .mockResolvedValueOnce([
        { user, state: "COMMENTED", submitted_at: "review" },
        { user, state: "PENDING" },
      ]);
    expect(await github({ rest, paginate }).pullActivity(48)).toEqual([
      { user, at: "conversation" },
      { user, at: "inline" },
      { user, at: "review" },
    ]);
    expect(paginate).toHaveBeenCalledWith(rest.pulls.listReviewComments, {
      owner: "o",
      repo: "r",
      pull_number: 48,
      per_page: 100,
    });
  });
});
