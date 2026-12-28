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

## What the fork carries (2026-12-21)

| Change | Files | Status |
|---|---|---|
| Polls: `poll_<id>` property after every answer, `reward_code` card on the first answer | `src/server/polls.ts`, `test/newsletters.test.ts` | fork-only (`Fork:`); upstream's `save_property` and action cards cover new polls |
| Volume alerts: brand admins are warned when daily mail or sign-ups spike (hourly, minute 7) | `src/server/volume-alerts.ts`, `src/server/cron.ts` (one line) | fork-only (`Fork:`) |
| Sign-up confirmations in Russian, opt-in per form (`confirmation_language`) | `src/lib/signup-form-render.ts`, `src/server/signup-forms.ts` | fork-only (`Fork:`); an upstream candidate (a language per form) |
| Live segments refresh every 3 hours, not 15 minutes: each refresh reads every contact of the brand (D1 rows) | `src/server/live-segments.ts`, `test/live-segments.test.ts` | fork-only (`Fork:`) |
| Local deploy script and its config ignored | `.gitignore` | fork-only (`Fork:`) |
| This file and the weekly sync check | `FORK.md`, `scripts/fork-sync.sh` | fork-only |
| The structure sensor: a named place for every file (solo-factory's `entropy.py` and base, same bytes), run by the Stop gate and pre-commit | `scripts/entropy.py`, `scripts/entropy-base.toml`, `scripts/entropy.toml`, `.solo-verify`, `.githooks/pre-commit` | fork-only |

When a PR merges, the next upstream merge makes that row's diff disappear: delete the row.

## Deploy

The fork has no Workers Builds and no GitHub Actions runs, so a push to `main` deploys nothing
(CLAUDE.md describes upstream's setup). Prod is deployed by hand with `./deploy.sh` (gitignored),
which reads `.mailroom-config.json`. Found 2026-12-14, when a pushed merge stayed undeployed.

## Weekly sync

`scripts/fork-sync.sh` test-merges `upstream/main` into `origin/main` in a throwaway worktree, runs
typecheck and the tests, and prints a verdict (nothing new, CONFLICTS, GREEN or RED). It never
pushes or deploys; a green merge stays on a local branch `sync/upstream-<date>`. An Orca automation
runs it every Monday and reports. A merge that grows upstream's own files past the sensor's ratchet
(`scripts/entropy.toml`) has the counts re-recorded inside the merge commit: that growth is
upstream's debt, and the ratchet keeps guarding only what the fork writes (Rustam, 2026-12-21).
`--check` exits 0 only when upstream has something new.

## Upstream candidates (found in use, not sent yet)

- **A receive-only domain breaks inbox replies.** A reply leaves from the address the mail came to
  (`replyDefaults` in `src/server/conversations.ts`); with `sending` off on that domain every reply is
  `403 invalid_from_address`, while receiving looks fine. Mailroom could warn on the domain page, or
  turn sending on with receiving. Hit on two brands, 2026-12-05.
- **A conversation's contact is `From`, even when the mail is the brand's own relay** (a website form
  sending as `forms@news.<brand>` with `Reply-To: <person>`). Replies still reach the person through
  Reply-To; the contact list shows the form. Reading Reply-To when `From` is one of the brand's own
  sending addresses would fix it.
