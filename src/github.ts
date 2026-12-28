import type { getOctokit } from "@actions/github";
import type { Writer } from "./actions.js";
import { messages } from "./messages.js";

export interface PullRequestState {
  number: number;
  baseRefName: string;
  repositoryUrl: string;
  isDraft: boolean;
  authorIsBot: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  labels: string[];
}

interface PullRequestPage {
  repository: {
    url: string;
    pullRequests: {
      nodes: Array<
        Pick<PullRequestState, "number" | "baseRefName" | "isDraft" | "mergeable"> & {
          author: { __typename: string } | null;
          labels: { nodes: { name: string }[]; pageInfo: { hasNextPage: boolean } };
        }
      >;
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  };
}

interface Actor {
  login: string;
  __typename: string;
}

interface WriterReview {
  author: Actor | null;
  state: string;
  submittedAt: string | null;
  commit: { oid: string } | null;
}

export interface ReviewState {
  author: string;
  head: string;
  forcePushedAt?: string;
  opinions: WriterReview[];
}

interface ReviewPage {
  repository: {
    pullRequest: {
      state: string;
      isDraft: boolean;
      author: Actor | null;
      headRefOid: string;
      timelineItems: { nodes: { createdAt: string }[] };
      latestOpinionatedReviews: {
        nodes: WriterReview[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } | null;
  };
}

export interface PullActivity {
  user: { login: string; type: string } | null;
  at: string | undefined;
}

export interface IssueState {
  state: "open" | "closed";
  isPullRequest: boolean;
  assignees: string[];
  labels: string[];
}

/** Read-only queries features may make. Tests use a fake; production uses OctokitGitHub. */
export interface Reader {
  defaultBranch(): Promise<string>;
  readFile(path: string, ref: string): Promise<string | null>;
  openPullRequests(): Promise<PullRequestState[]>;
  reviewState(pr: number): Promise<ReviewState | null>;
  pullActivity(pr: number): Promise<PullActivity[]>;
  /** When this label was last applied, in milliseconds since the Unix epoch. */
  lastLabelAppliedAt(issue: number, label: string): Promise<number | null>;
  /** Fresh state, not the event payload: another run may have changed it since the event fired. */
  issue(issue: number): Promise<IssueState>;
  /** Numbers of open issues (not PRs) in this repo assigned to `login`. */
  openIssuesAssignedTo(login: string): Promise<number[]>;
  /** Issues in this repo that the PR will close (`Closes #12`, or linked in the sidebar). */
  linkedIssues(pr: number): Promise<number[]>;
  /** Id of RepoHerd's own earlier comment containing `marker`, or null. */
  findBotComment(issue: number, marker: string): Promise<number | null>;
}

type Octokit = ReturnType<typeof getOctokit>;

export class OctokitGitHub implements Reader, Writer {
  constructor(
    private octokit: Octokit,
    private owner: string,
    private repo: string,
  ) {}

  private get r() {
    return { owner: this.owner, repo: this.repo };
  }

  async defaultBranch(): Promise<string> {
    const { data } = await this.octokit.rest.repos.get(this.r);
    if (!data.default_branch) throw new Error(messages.missingDefaultBranch);
    return data.default_branch;
  }

  async openPullRequests(): Promise<PullRequestState[]> {
    const pulls: PullRequestState[] = [];
    let after: string | null = null;
    // REST's list endpoint omits mergeability. GraphQL gives us a whole page in one read.
    do {
      const data: PullRequestPage = await this.octokit.graphql<PullRequestPage>(
        `query($owner: String!, $repo: String!, $after: String) {
          repository(owner: $owner, name: $repo) {
            url
            pullRequests(states: [OPEN], first: 50, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
              nodes {
                number baseRefName isDraft mergeable
                author { __typename }
                labels(first: 100) { nodes { name } pageInfo { hasNextPage } }
              }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
        { ...this.r, after },
      );
      for (const { author, labels, ...pr } of data.repository.pullRequests.nodes) {
        pulls.push({
          ...pr,
          repositoryUrl: data.repository.url,
          authorIsBot: author?.__typename === "Bot",
          labels: labels.pageInfo.hasNextPage ? (await this.issue(pr.number)).labels : labels.nodes.map((l) => l.name),
        });
      }
      const page: PullRequestPage["repository"]["pullRequests"]["pageInfo"] = data.repository.pullRequests.pageInfo;
      if (!page.hasNextPage) break;
      if (!page.endCursor || page.endCursor === after) throw new Error(messages.missingPullCursor);
      after = page.endCursor;
    } while (after);
    return pulls;
  }

  async reviewState(pr: number): Promise<ReviewState | null> {
    let after: string | null = null;
    let snapshot: ReviewState | null = null;
    do {
      const data: ReviewPage = await this.octokit.graphql<ReviewPage>(
        `query($owner: String!, $repo: String!, $pr: Int!, $after: String) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $pr) {
              state isDraft headRefOid author { login __typename }
              timelineItems(last: 1, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
                nodes { ... on HeadRefForcePushedEvent { createdAt } }
              }
              latestOpinionatedReviews(first: 100, after: $after, writersOnly: true) {
                nodes { author { login __typename } state submittedAt commit { oid } }
                pageInfo { hasNextPage endCursor }
              }
            }
          }
        }`,
        { ...this.r, pr, after },
      );
      const pull: ReviewPage["repository"]["pullRequest"] = data.repository.pullRequest;
      if (!pull || pull.state !== "OPEN" || pull.isDraft || pull.author?.__typename !== "User" || !pull.headRefOid)
        return null;
      const forcePushedAt = pull.timelineItems.nodes[0]?.createdAt;
      if (snapshot && (snapshot.head !== pull.headRefOid || snapshot.forcePushedAt !== forcePushedAt)) return null;
      snapshot ??= { author: pull.author.login, head: pull.headRefOid, forcePushedAt, opinions: [] };
      const { nodes, pageInfo } = pull.latestOpinionatedReviews;
      snapshot.opinions.push(...nodes);
      if (!pageInfo.hasNextPage) break;
      if (!pageInfo.endCursor || pageInfo.endCursor === after) throw new Error(messages.missingPullCursor);
      after = pageInfo.endCursor;
    } while (after);
    return snapshot;
  }

  async pullActivity(pr: number): Promise<PullActivity[]> {
    const { issues, pulls } = this.octokit.rest;
    const params = { ...this.r, pull_number: pr, per_page: 100 };
    const comments = await this.octokit.paginate(issues.listComments, { ...this.r, issue_number: pr, per_page: 100 });
    const inline = await this.octokit.paginate(pulls.listReviewComments, params);
    const reviews = await this.octokit.paginate(pulls.listReviews, params);
    return [
      ...comments.map((c) => ({ user: c.user, at: c.created_at })),
      ...inline.map((c) => ({ user: c.user, at: c.created_at })),
      ...reviews.filter((r) => r.state !== "PENDING").map((r) => ({ user: r.user, at: r.submitted_at })),
    ];
  }

  async lastLabelAppliedAt(issue: number, label: string): Promise<number | null> {
    const events = await this.octokit.paginate(this.octokit.rest.issues.listEvents, {
      ...this.r,
      issue_number: issue,
      per_page: 100,
    });
    const name = label.toLowerCase();
    let latest: number | null = null;
    for (const event of events) {
      if (event.event !== "labeled" || !("label" in event) || event.label?.name.toLowerCase() !== name) continue;
      const at = Date.parse(event.created_at);
      if (Number.isFinite(at)) latest = Math.max(latest ?? at, at);
    }
    return latest;
  }

  /** File text at `ref`, or null if it does not exist. */
  async readFile(path: string, ref: string): Promise<string | null> {
    try {
      const { data } = await this.octokit.rest.repos.getContent({ ...this.r, path, ref });
      if (Array.isArray(data) || data.type !== "file" || !("content" in data)) {
        throw new Error(`${path} on ${ref} is not a file`);
      }
      return Buffer.from(data.content, "base64").toString("utf8");
    } catch (e: any) {
      if (e?.status === 404) return null;
      throw e;
    }
  }

  async issue(issue: number): Promise<IssueState> {
    const { data } = await this.octokit.rest.issues.get({ ...this.r, issue_number: issue });
    return {
      state: data.state === "closed" ? "closed" : "open",
      isPullRequest: Boolean(data.pull_request),
      assignees: (data.assignees ?? []).map((a) => a.login),
      labels: data.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))),
    };
  }

  async openIssuesAssignedTo(login: string): Promise<number[]> {
    const items = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
      ...this.r,
      assignee: login,
      state: "open",
      per_page: 100,
    });
    return items.filter((i) => !i.pull_request).map((i) => i.number);
  }

  async linkedIssues(pr: number): Promise<number[]> {
    // GraphQL knows every closing reference GitHub recognises, including sidebar links.
    const data: any = await this.octokit.graphql(
      `query($owner: String!, $repo: String!, $pr: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $pr) {
            closingIssuesReferences(first: 25) { nodes { number repository { nameWithOwner } } }
          }
        }
      }`,
      { owner: this.owner, repo: this.repo, pr },
    );
    const nodes: any[] = data.repository?.pullRequest?.closingIssuesReferences?.nodes ?? [];
    const here = `${this.owner}/${this.repo}`.toLowerCase();
    return nodes.filter((n) => n.repository.nameWithOwner.toLowerCase() === here).map((n) => n.number);
  }

  async findBotComment(issue: number, marker: string): Promise<number | null> {
    const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      ...this.r,
      issue_number: issue,
      per_page: 100,
    });
    // Only a bot's comment: anyone could paste the marker into their own comment.
    const found = comments.find((c) => c.user?.type === "Bot" && c.body?.includes(marker));
    return found ? found.id : null;
  }

  async comment(issue: number, body: string): Promise<void> {
    await this.octokit.rest.issues.createComment({ ...this.r, issue_number: issue, body });
  }

  async updateComment(id: number, body: string): Promise<void> {
    await this.octokit.rest.issues.updateComment({ ...this.r, comment_id: id, body });
  }

  async setStatus(sha: string, state: "success" | "failure", description: string, context: string): Promise<void> {
    await this.octokit.rest.repos.createCommitStatus({
      ...this.r,
      sha,
      state,
      context,
      description: description.slice(0, 140), // GitHub's limit
    });
  }

  async addLabel(issue: number, label: string): Promise<void> {
    await this.octokit.rest.issues.addLabels({ ...this.r, issue_number: issue, labels: [label] });
  }

  async removeLabel(issue: number, label: string): Promise<void> {
    try {
      await this.octokit.rest.issues.removeLabel({ ...this.r, issue_number: issue, name: label });
    } catch (e: any) {
      if (e?.status !== 404) throw e; // someone already removed it
    }
  }

  async assign(issue: number, login: string): Promise<string[]> {
    const { data } = await this.octokit.rest.issues.addAssignees({
      ...this.r,
      issue_number: issue,
      assignees: [login],
    });
    return (data.assignees ?? []).map((a) => a.login);
  }

  async unassign(issue: number, login: string): Promise<void> {
    await this.octokit.rest.issues.removeAssignees({ ...this.r, issue_number: issue, assignees: [login] });
  }
}
