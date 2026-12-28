# Configuration

RepoHerd reads `.github/repoherd.yml` from your **default branch**. Every option is optional. A typo is an error, so mistakes never go unnoticed.

```yaml
mode: active # off, shadow (default: only report) or active

claims:
  enabled: true # default true
  max_per_user: 2 # open issues one person can hold, 1 to 50 (default 2)
  blocked_labels: # issues with these labels can't be taken (default none)
    - maintainers-only

checks:
  enabled: true # default true
  skip_maintainers: true # don't check pull requests by maintainers (default true)
  linked_issue:
    enabled: true # default true

pr_size:
  enabled: true # default false

conflicts:
  enabled: true # default false
```

## Issue claims: `claims`

| Comment    | What happens                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------ |
| `/take`    | You get the issue, unless it's closed, taken, has a blocked label, or you already hold too many. |
| `/release` | You give the issue back so someone else can take it.                                             |

If RepoHerd says no, it replies with the reason. A command only counts when it is alone on its line, so quoting someone else's `/take` does nothing.

## Pull request checks: `checks`

RepoHerd runs every enabled check and sets one status, `repoherd/checks`. If something needs fixing, it posts one comment and updates it as the author fixes things.

| Check          | What it checks                                                | Options   | Default |
| -------------- | ------------------------------------------------------------- | --------- | ------- |
| `linked_issue` | The pull request closes at least one issue in the repository. | `enabled` | on      |

More checks are [waiting to be built](https://github.com/Viranshul-P/repoherd/issues?q=is%3Aissue+is%3Aopen+label%3A%22area%3A+checks%22).

## Size labels: `pr_size`

Adds one label to each pull request and keeps it up to date: `size: S` (up to 50 changed lines), `size: M` (up to 250) or `size: L` (more). Lock files and generated files count too.

## Merge conflicts: `conflicts`

Set `conflicts.enabled` to `true` and add a schedule to your RepoHerd workflow on the default branch. A merge into the base branch can cause a conflict even if the contributor never pushes again. Keep your other triggers and use a separate concurrency group for scheduled runs so two scans can't both post a reminder:

```yaml
on:
  # Keep your issue_comment and pull_request_target triggers here.
  schedule:
    - cron: "17 * * * *"

concurrency:
  group: repoherd-${{ github.event.issue.number || github.event.pull_request.number || 'schedule' }}
  cancel-in-progress: false
```

This example scans open pull requests hourly, skipping drafts and bots. RepoHerd reads mergeability in batches of 50. If GitHub is still checking a pull request, RepoHerd leaves its labels alone until the next scan.

In active mode a conflict gets the `needs-rebase` label and one comment with rebase commands for the actual base branch. RepoHerd checks its previous comments on conflicting pull requests before posting. It removes the label when the conflict clears and can add it again later without repeating the comment. Shadow mode only reports these actions. The standard workflow permissions are sufficient.

## Quiet pull requests: `stale_prs`

Use the [schedule and concurrency group above](#merge-conflicts-conflicts) on the default branch. You can leave conflict checks disabled. Start in shadow mode to see which existing PRs would get a reminder.

```yaml
stale_prs:
  enabled: true # default false
  remind_after_days: 14 # positive whole days
```

On each scan, RepoHerd looks for outstanding changes requested by someone with write access on the current PR head. It skips drafts and bots. A conflict alone never triggers a reminder. A dismissal or a later approval from the same reviewer clears that request.

After the configured number of quiet days, RepoHerd adds `stale` and posts one reminder per PR. New human comments and reviews reset the quiet period. If they happen after RepoHerd adds the label, the next scan clears it even if another quiet period has already passed. Bot activity does not reset it. If the author pushes or replies (including inline), the PR is back with the reviewers until someone requests changes again. RepoHerd never closes the PR.
