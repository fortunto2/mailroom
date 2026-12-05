# This fork

fortunto2/mailroom follows [RVP97/mailroom](https://github.com/RVP97/mailroom) (remote `upstream`)
and keeps its own diff as small as it can, so that merging upstream stays conflict-free.

## Rules

- Generic changes go upstream as a PR (one change per PR, branch cut from `upstream/main`, with its
  test). Until it merges, the fork carries the same lines byte for byte: no `Fork:` comment in that
  code, because a different line would conflict when upstream takes the PR.
- Code only the fork needs is marked with a `Fork:` comment and listed below.
- No D1 migrations of our own, ever: upstream's numbering would collide with them.
- Anything bigger lives in its own service next to Mailroom and talks to it through the public API
  (the forms service is one).

## What the fork carries (2026-12-05)

| Change | Files | Status |
|---|---|---|
| Server-side sign-ups with a brand key: `POST /api/signup-forms/:id/signups` | `src/server/api.ts`, `src/server/signup-forms.ts`, `README.md`, `test/signup-forms.test.ts` | upstream PR [#4](https://github.com/RVP97/mailroom/pull/4) (the PR also adds a row to the API docs page) |
| SES mailbox-simulator recipients kept out of the counters | `src/server/events.ts`, `test/events.test.ts` | upstream PR [#5](https://github.com/RVP97/mailroom/pull/5) |
| Forwarded copy: Reply-To also names the receiving address; a rule doesn't forward back to its own target | `src/server/inbound-rules.ts`, `test/inbound.test.ts` | upstream PR [#6](https://github.com/RVP97/mailroom/pull/6) |
| Polls: `poll_<id>` property after every answer, `reward_code` card on the first answer | `src/server/polls.ts`, `test/newsletters.test.ts` | fork-only (`Fork:`); upstream's `save_property` and action cards cover new polls |
| Local deploy script and its config ignored | `.gitignore` | fork-only (`Fork:`) |
| This file and the weekly sync check | `FORK.md`, `scripts/fork-sync.sh` | fork-only |

When a PR merges, the next upstream merge makes that row's diff disappear: delete the row.

## Weekly sync

`scripts/fork-sync.sh` test-merges `upstream/main` into `origin/main` in a throwaway worktree, runs
typecheck and the tests, and prints a verdict (nothing new, CONFLICTS, GREEN or RED). It never
pushes or deploys; a green merge stays on a local branch `sync/upstream-<date>`. An Orca automation
runs it every Monday and reports. `--check` exits 0 only when upstream has something new.

## Upstream candidates (found in use, not sent yet)

- **A receive-only domain breaks inbox replies.** A reply leaves from the address the mail came to
  (`replyDefaults` in `src/server/conversations.ts`); with `sending` off on that domain every reply is
  `403 invalid_from_address`, while receiving looks fine. Mailroom could warn on the domain page, or
  turn sending on with receiving. Hit on two brands, 2026-12-05.
- **A conversation's contact is `From`, even when the mail is the brand's own relay** (a website form
  sending as `forms@news.<brand>` with `Reply-To: <person>`). Replies still reach the person through
  Reply-To; the contact list shows the form. Reading Reply-To when `From` is one of the brand's own
  sending addresses would fix it.
