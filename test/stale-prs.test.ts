import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { runStalePrs } from "../src/features/stale-prs.js";
import type { PullActivity, PullRequestState, ReviewState } from "../src/github.js";
import { fakeReader, prEvent } from "./fakes.js";

const schedule = { kind: "schedule", owner: "o", repo: "r" } as const;
const on = parseConfig("stale_prs:\n  enabled: true");
const pr: PullRequestState = {
  number: 48,
  isDraft: false,
  authorIsBot: false,
  labels: ["bug"],
  mergeable: "CONFLICTING",
  baseRefName: "main",
  repositoryUrl: "https://github.com/o/r",
};
const labeled = { ...pr, labels: ["bug", "Stale"] };
const requested = {
  author: { __typename: "User", login: "maintainer" },
  submittedAt: "2026-01-01T00:00:00Z",
  state: "CHANGES_REQUESTED",
  commit: { oid: "reviewed" },
};
const waiting: ReviewState = { author: "alice", head: "reviewed", opinions: [requested] };
const now = Date.parse("2026-01-15T00:00:00Z");
const add = { type: "addLabel", issue: 48, label: "stale" };
const remove = { ...add, type: "removeLabel" };
const comment = { type: "comment", issue: 48, body: expect.stringContaining("<!-- repoherd:stale-prs -->") };

function fixture(pull = pr, review: ReviewState | null = waiting, activity: PullActivity[] = []) {
  return fakeReader({
    openPullRequests: async () => [pull],
    reviewState: async () => review,
    pullActivity: async () => activity,
  });
}

describe("runStalePrs", () => {
  it("only scans when explicitly enabled on a schedule", async () => {
    const openPullRequests = vi.fn();
    const reader = fakeReader({ openPullRequests });
    expect(await runStalePrs(schedule, parseConfig(null), reader, now)).toEqual([]);
    expect(await runStalePrs(prEvent(), on, reader, now)).toEqual([]);
    expect(openPullRequests).not.toHaveBeenCalled();
  });

  it("skips drafts and bot PRs without fetching reviews", async () => {
    const reviewState = vi.fn();
    const reader = fakeReader({
      openPullRequests: async () => [
        { ...pr, isDraft: true },
        { ...pr, authorIsBot: true },
      ],
      reviewState,
    });
    expect(await runStalePrs(schedule, on, reader, now)).toEqual([]);
    expect(reviewState).not.toHaveBeenCalled();
  });

  it("waits exactly the configured number of days", async () => {
    expect(await runStalePrs(schedule, on, fixture(), now - 1)).toEqual([]);
    expect(await runStalePrs(schedule, on, fixture(), now)).toEqual([add, comment]);
    const custom = parseConfig("stale_prs:\n  enabled: true\n  remind_after_days: 20");
    expect(await runStalePrs(schedule, custom, fixture(), now)).toEqual([]);
  });

  it("does not nag a contributor waiting for review, even with a merge conflict", async () => {
    for (const opinions of [
      [],
      [{ ...requested, state: "APPROVED" }],
      [{ ...requested, state: "DISMISSED" }],
      [{ ...requested, author: { login: "robot", __typename: "Bot" } }],
      [{ ...requested, commit: null }],
      [{ ...requested, submittedAt: null }],
    ]) {
      expect(await runStalePrs(schedule, on, fixture(pr, { ...waiting, opinions }), now)).toEqual([]);
    }
  });

  it("does not reuse a change request after a push of an old commit and 14 more quiet days", async () => {
    const later = Date.parse("2026-02-01T00:00:00Z");
    for (const update of [{ head: "old-dated-fix" }, { forcePushedAt: "2026-01-02T00:00:00Z" }]) {
      const fixed = { ...waiting, ...update };
      expect(await runStalePrs(schedule, on, fixture(pr, fixed), later)).toEqual([]);
      expect(await runStalePrs(schedule, on, fixture(labeled, fixed), later)).toEqual([remove]);
    }
  });

  it("hands the PR back after an author response until a writer requests changes again", async () => {
    const reply = { user: { type: "User", login: "Alice" }, at: "2026-01-02T00:00:00Z" };
    const later = Date.parse("2026-02-01T00:00:00Z");
    expect(await runStalePrs(schedule, on, fixture(labeled, waiting, [reply]), later)).toEqual([remove]);
    const next = { ...requested, author: { login: "other", __typename: "User" }, submittedAt: "2026-01-03T00:00:00Z" };
    const again = fixture(pr, { ...waiting, opinions: [next, requested] }, [reply]);
    expect(await runStalePrs(schedule, on, again, now)).toEqual([]);
    expect(await runStalePrs(schedule, on, again, later)).toEqual([add, comment]);
  });

  it("clears stale on fresh human activity but ignores the bot's own reminder", async () => {
    const at = "2026-01-14T00:00:00Z";
    const human = { user: { type: "User", login: "bob" }, at };
    const bot = { user: { type: "Bot", login: "github-actions" }, at };
    expect(await runStalePrs(schedule, on, fixture(labeled, waiting, [human]), now)).toEqual([remove]);
    expect(await runStalePrs(schedule, on, fixture(pr, waiting, [bot]), now)).toEqual([add, comment]);
  });

  it("clears stale after a maintainer comment even when the next scan misses the quiet period", async () => {
    const config = parseConfig("stale_prs:\n  enabled: true\n  remind_after_days: 1");
    const labeledAt = Date.parse("2026-01-01T12:00:00Z");
    const scannedAt = Date.parse("2026-01-03T12:00:00Z");
    const request = { ...requested, submittedAt: "2025-12-31T12:00:00Z" };
    const activity = { user: { type: "User", login: "maintainer" }, at: "2026-01-02T06:00:00Z" };
    const reader = {
      ...fixture(labeled, { ...waiting, opinions: [request] }, [activity]),
      lastLabelAppliedAt: vi.fn(async () => labeledAt),
      findBotComment: async () => 100,
    };

    expect(await runStalePrs(schedule, config, reader, scannedAt)).toEqual([remove]);
    expect(reader.lastLabelAppliedAt).toHaveBeenCalledWith(48, "stale");
    expect(
      await runStalePrs(
        schedule,
        config,
        { ...reader, lastLabelAppliedAt: async () => Date.parse("2026-01-02T08:00:00Z") },
        scannedAt,
      ),
    ).toEqual([]);
    expect(
      await runStalePrs(
        schedule,
        config,
        { ...reader, pullActivity: async () => [{ ...activity, user: { type: "Bot", login: "github-actions" } }] },
        scannedAt,
      ),
    ).toEqual([]);
  });

  it("never reminds twice and retries only the missing action", async () => {
    const findBotComment = vi.fn(async () => 100);
    expect(await runStalePrs(schedule, on, { ...fixture(labeled), findBotComment }, now)).toEqual([]);
    expect(findBotComment).toHaveBeenCalledWith(48, "<!-- repoherd:stale-prs -->");
    expect(await runStalePrs(schedule, on, { ...fixture(), findBotComment }, now)).toEqual([add]);
    expect(await runStalePrs(schedule, on, fixture(labeled), now)).toEqual([comment]);
  });

  it("skips uncertain snapshots and propagates failed reads", async () => {
    expect(await runStalePrs(schedule, on, fixture(labeled, null), now)).toEqual([]);
    expect(await runStalePrs(schedule, on, fixture(pr, waiting, [{ user: null, at: undefined }]), now)).toEqual([]);
    const reader = { ...fixture(), findBotComment: vi.fn().mockRejectedValue(new Error("read failed")) };
    await expect(runStalePrs(schedule, on, reader, now)).rejects.toThrow("read failed");
  });
});
