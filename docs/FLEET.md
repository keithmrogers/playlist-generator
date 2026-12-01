# Running the agent fleet

## The roles
| Agent | Does | Never |
|---|---|---|
| **lead** | Owns CLAUDE.md, openspec/, docs/, .claude/, .github/ and the REST/SSE contract. Turns requests into GitHub issues, orders them by dependency, hands them out | Writes feature code |
| **builder** | Implements one issue in `client-app/` and opens a PR | Edits the contract, docs, CI or Containerfile |
| **reviewer** | Reviews a PR against its issue and CLAUDE.md's invariants, builds and tests it, posts a review | Fixes code itself. It hasn't seen the work being built, which is the point |

Each agent is defined in `.claude/agents/`. There's one builder because the codebase is small. Run several builder instances in parallel, each on its own issue in its own worktree.

## The loop
1. **Plan.** Ask the lead to file issues for the change, with dependencies marked. Bigger features go through `/opsx:propose` first.
2. **Contract.** If an endpoint or the `NowPlayingState` SSE shape changes, the lead builds and merges that issue first.
3. **Fan out.** Run one builder per independent issue, each in its own worktree.
4. **Review.** The reviewer checks each PR, and `ci` must be green.
5. **Merge and release.** You merge. Release with Actions → **release** (see CLAUDE.md).

## Two ways to run it

**A: one session dispatches the others.** Open Claude Code in the repo and say:
> Act as the lead. File issues for <change>. Then dispatch a builder on each ready issue in an isolated worktree, and run the reviewer on each PR.

**B: one terminal per agent.**
```bash
git worktree add ../pg-<n> -b <n>-<slug>
# in that folder: start `claude`, tell it it's the builder and which issue to work on
```

## What to watch for
- **Contract drift.** The server and `app.js` disagreeing on SSE fields or endpoints. That's why contract changes go through the lead first.
- **Invariant breaks.** Spurious track advances, leaked `advancing` flags, orphaned yt-dlp processes. The reviewer checks these explicitly.
- **"Done" without proof.** Tests and CI are the gate, not the agent's own claim. Real Discord voice can't be tested in CI, so the builder must say when a change was only verified by tests.
