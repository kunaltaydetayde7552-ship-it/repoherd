import type { PlannedAction } from "../actions.js";
import type { Config } from "../config.js";
import type { Event } from "../context.js";
import type { Reader, ReviewState } from "../github.js";
import { messages } from "../messages.js";

const label = "stale";
const marker = "<!-- repoherd:stale-prs -->";
const day = 24 * 60 * 60 * 1000;

// GitHub may keep a change request open after a fix. The reviewed SHA, unlike
// the date on a commit, tells us whether the author has pushed a different head.
function waitingSince(pr: ReviewState): number | null {
  let latest: number | null = null;
  for (const review of pr.opinions) {
    if (review.state !== "CHANGES_REQUESTED" || review.author?.__typename !== "User") continue;
    if (!review.submittedAt || !review.commit || !review.author.login) return null;
    const at = Date.parse(review.submittedAt);
    if (!Number.isFinite(at)) return null;
    if (review.commit.oid === pr.head) latest = Math.max(latest ?? at, at);
  }
  // A force push can return the branch to the very same SHA.
  if (latest !== null && pr.forcePushedAt && !(Date.parse(pr.forcePushedAt) < latest)) return null;
  return latest;
}

async function needsReminder(issue: number, cutoff: number, reader: Reader, labeled: boolean): Promise<boolean | null> {
  const pr = await reader.reviewState(issue);
  if (!pr || !pr.author) return null;
  const requested = waitingSince(pr);
  if (requested === null || requested > cutoff) return false;

  const labeledAt = labeled ? await reader.lastLabelAppliedAt(issue, label) : null;
  const author = pr.author.toLowerCase();
  let uncertain = false;
  for (const { user, at } of await reader.pullActivity(issue)) {
    if (user?.type === "Bot") continue;
    const time = Date.parse(at ?? "");
    if (!user?.login || !Number.isFinite(time)) {
      uncertain = true;
      continue;
    }
    const isAuthor = user.login.toLowerCase() === author;
    if (time > cutoff || (isAuthor && time >= requested)) return false;
    // A delayed scan can miss the quiet period after activity on a labeled PR.
    if (!isAuthor && user.type === "User" && labeledAt !== null && time > labeledAt) return false;
  }
  return uncertain ? null : true;
}

export async function runStalePrs(
  event: Event,
  config: Config,
  reader: Reader,
  now = Date.now(),
): Promise<PlannedAction[]> {
  if (event.kind !== "schedule" || !config.stale_prs.enabled) return [];
  const cutoff = now - config.stale_prs.remind_after_days * day;
  const actions: PlannedAction[] = [];
  for (const pr of await reader.openPullRequests()) {
    if (pr.isDraft || pr.authorIsBot) continue;
    const issue = pr.number;
    const labeled = pr.labels.some((name) => name.toLowerCase() === label);
    const stale = await needsReminder(issue, cutoff, reader, labeled);
    if (stale === null) continue;
    if (stale !== labeled) actions.push({ type: stale ? "addLabel" : "removeLabel", issue, label });
    if (stale && (await reader.findBotComment(issue, marker)) === null) {
      actions.push({ type: "comment", issue, body: `${messages.stalePr}\n\n${marker}` });
    }
  }
  return actions;
}
