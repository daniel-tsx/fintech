---
name: adversarial-attack
description: Spawn a fresh-context adversarial breaker subagent to actively attack the feature on the current branch against the running app or isolated harness and report whether it broke or held. Use during PR verification or before merging T1/T2 features.
---

# Adversarial Break-Test (Fresh Context)

Spawn a **brand-new subagent context** (`adversarial-breaker`) that never saw how the feature was implemented. Its job is to try to break the branch's feature against the running local app or isolated harness and report concrete proof.

## Automated CLI Mode (Default via `pnpm verify:pr`)

Run:
```sh
pnpm verify:attack --slug <task-slug> --base origin/main --target http://localhost:3000
```
Or automatically as part of `pnpm verify:pr --slug <task-slug>` when `adversarialAttack.autoSpawn` is `true` in `pr-verify.config.json`.

## Interactive Host Subagent Mode (Antigravity / Claude Code / Codex)

When spawning via your host's native subagent tool instead of CLI:
1. Ensure work is committed on the task branch and record `HEAD=$(git rev-parse HEAD)` and `EPIC_SHA=$(sha256sum .tmp/<slug>/epic.md)`.
2. Ensure the local app or test harness is reachable (or pass how to invoke it safely with mocked external boundaries).
3. Spawn a **fresh** read-only subagent using `.claude/agents/adversarial-breaker.md` instructions. Pass ONLY:
   - `HEAD` SHA, base ref, and worktree path
   - Path to `.tmp/<slug>/epic.md`
   - Target local URL / harness instructions
   - **Never** pass the implementer's reasoning, summary, or claim that the feature works.
4. Save the subagent's full output to a new immutable file `.tmp/<slug>/attack-<n>.md` (never overwrite an earlier attempt) with these header lines at the top:
   ```markdown
   Reviewed SHA: <HEAD>
   Brief: <EPIC_SHA>
   Agent: adversarial-breaker
   ```
   and confirm the last line contains the valid `<!-- adversarial-verdict: {...} -->` JSON.
5. If `status === "BROKEN"` (`p0 > 0` or `p1 > 0` or `blocking === true`): treat every reproduced break as a blocker—add a regression test reproducing the break, fix the root cause, commit, and run a **fresh** adversarial attack on the new `HEAD`.
