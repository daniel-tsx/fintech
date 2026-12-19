# AI-assisted engineering workflow

Status: current. Owner: working process; [AGENTS.md](../AGENTS.md) owns repository rules.

AI tools help inspect code, trace transaction boundaries, draft changes and run checks. The repository records evidence in code, tests, migrations and documents. Generated explanations and passing mocks do not establish real-money correctness.

## Work loop

1. **Inspect.** Classify the [task size](../AGENTS.md#task-size), then read what it requires, Git status and executable code. Identify current versus historical behavior.
2. **Define.** State the concrete outcome, affected invariant and risk-based verification scope. For a race, name both competing transactions and the expected committed result.
3. **Change.** Make the smallest diff. Preserve hand-written migrations, provider/API idempotency, ledger business references and ownership checks.
4. **Verify.** Follow the [risk-based verification commands](verification.md#risk-based-verification), including isolated Docker integration for affected infrastructure boundaries. Observe UI behavior separately when it changes. Report PASS, FAIL or NOT RUN with evidence and reasons; unit mocks do not verify database locks or service integration.
5. **Record.** Assess documentation needs using [AGENTS.md's completion rules](../AGENTS.md#finish); update the owning document when needed. Label evidence as inspected, unit-tested, database-tested or observed in the browser. Record environment and failures.
6. **Review.** Read the final diff against the original scope. Human review remains necessary for financial semantics, security and any use beyond local study.

## Optional autonomous orchestration pilot

On explicit request, use the **locally authored** [`engineering-workflow`](../.agents/skills/engineering-workflow/SKILL.md) skill to coordinate planning, independent plan/code reviews, bounded corrections and human acceptance. It is separate from the pinned vendored skills in `skill-sources.json`: do not add it to that upstream manifest or edit upstream content. The Codex and Claude copies are identical and checked by `node scripts/check-engineering-workflow.mjs`, which also mirrors the three other local skills: `independent-review` (a fresh Opus 5.5 high-effort reviewer, defined in [`.claude/agents/independent-reviewer.md`](../.claude/agents/independent-reviewer.md), and triage of its findings), `ship-pr` (rebase, guards, checks and an authorized PR), and `adversarial-attack` (a fresh read-only breaker subagent defined in [`.claude/agents/adversarial-breaker.md`](../.claude/agents/adversarial-breaker.md)). The existing `.tmp/` ignore rule holds scoped plans and review handoffs; no new permanent per-run audit reports are required by this pilot.

The first Fintech pilot is **DESIGN_ONLY** against the local R2-B2 Run A design brief: independent review may correct the plan but cannot implement B2-A, create migrations, activate financial scopes, push or deploy. If the host cannot run a genuinely fresh independent reviewer, mark the review blocked and hand off to a separate session. The skill is instructions only, not a background job or guaranteed native-agent launcher.

The approach is an original adaptation inspired by [Superpowers subagent-driven development](https://github.com/obra/superpowers/tree/main/skills/subagent-driven-development), [Superpowers requesting code review](https://github.com/obra/superpowers/tree/main/skills/requesting-code-review), and [Oh My Claude Code staged teams](https://github.com/Yeachan-Heo/oh-my-claudecode), integrated with the seven existing repository skills. No upstream skill code was copied.

## Review questions for payment changes

- Does local acceptance still commit intent, command, audit and replay response together?
- Can a retry after response loss reuse the same provider key without assuming failure?
- Can inbox processing receive evidence before consumer bookkeeping commits?
- Are attempt/payment identity, amount, currency and merchant checked before posting?
- Do ledger changes preserve balance, immutability and business-reference uniqueness?
- Does the proposed lock protect every relevant concurrent writer, including refunds/disputes?
- Are settlement, payout and provider state still described as distinct boundaries?

## Portable agent skills

[Skills](../AGENTS.md#skills) is the single source of shared routing rules. Claude Code imports it through `@AGENTS.md` in [CLAUDE.md](../CLAUDE.md). The skills are real repository files in `.agents/skills/` for Codex and `.claude/skills/` for Claude Code; no symlinks, global settings or application dependencies are installed (project-local Claude PreToolUse verification hooks are declared in `.claude/settings.json`).

### Sources and maintenance

| Skills | Official source revision | Installed from |
| --- | --- | --- |
| `ponytail` | [DietrichGebert/ponytail@09c434ab](https://github.com/DietrichGebert/ponytail/tree/09c434ab73ca43761c5d8b0c5d341926c2fba710/skills/ponytail) | Existing `~/.agents/skills/ponytail`; matched upstream |
| `ponytail-review`, `ponytail-audit` | [DietrichGebert/ponytail@09c434ab](https://github.com/DietrichGebert/ponytail/tree/09c434ab73ca43761c5d8b0c5d341926c2fba710/skills) | Official upstream |
| `grilling` | [mattpocock/skills@abeeaf95](https://github.com/mattpocock/skills/tree/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/productivity/grilling) | Official upstream (updated from `5beb35b0`) |
| `codebase-design`, `domain-modeling`, `improve-codebase-architecture`, `grill-with-docs` | [mattpocock/skills@abeeaf95](https://github.com/mattpocock/skills/tree/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering) | Official upstream; `grill-with-docs` runs only on request and loads `grilling` plus `domain-modeling` |
| `systematic-debugging` | [obra/superpowers@bb92a777](https://github.com/obra/superpowers/tree/bb92a77741419a4ab5f06e711a283343f1ada0c3/skills/systematic-debugging) | Existing local tree; all 11 files matched upstream |
| `supabase-postgres-best-practices` | [supabase/agent-skills@c9be0e93](https://github.com/supabase/agent-skills/tree/c9be0e931b7930f7d02126d04774d904c381e7d7/skills/supabase-postgres-best-practices) | Existing local tree; all 36 files matched upstream |
| `vercel-react-best-practices` | [vercel-labs/agent-skills@063bee94](https://github.com/vercel-labs/agent-skills/tree/063bee94c3f4df8453406c830b0a7df0f2860278/skills/react-best-practices) | Official upstream; compiled `AGENTS.md` omitted and a `LICENSE` note added (see manifest adaptations) |
| `modern-web-guidance` | [GoogleChrome/modern-web-guidance@64a6d708](https://github.com/GoogleChrome/modern-web-guidance/tree/64a6d708f5a43f2cd3fde5d4d7db3905ba1bdf65/skills/modern-web-guidance) | Official upstream `SKILL.md` and root `LICENSE`; scoped trigger, commands pinned to npm `modern-web-guidance@1.0.1` with telemetry off, disclosure in `output.md` (see manifest adaptations) |
| `ui-taste` | [uizze.sh](https://uizze.sh/.well-known/agent-skills/index.json) `ui-taste` 0.3.0 (`uizze-design-v14`); domain-only, so pinned by the publisher's `CHECKSUMS.sha256` rather than a commit | Byte-identical publisher files (checked against that file on 2026-11-20); the default UI skill |
| `frontend-design` | [anthropics/skills@dbd4588f](https://github.com/anthropics/skills/tree/dbd4588f9e1033efb41dad4bef2f7947c8993d44/skills/frontend-design) | Official upstream; on request only, for a new UI or a full redesign |

[Source manifest](../.agents/skill-sources.json) records full commit/tree IDs, original paths and SHA-256 hashes (UTF-8, LF line endings). Each skill carries its upstream license file (MIT `LICENSE`; Apache-2.0 `LICENSE.txt` for `frontend-design` and `LICENSE` for `modern-web-guidance`; Apache-2.0 plus MIT notices for `ui-taste`, which also keeps its `NOTICE` and `MODIFICATIONS.md`); those licenses apply to the vendored skills, not the application. Vercel's repository declares MIT but ships no `LICENSE` file, so that skill's `LICENSE` is a repository-authored note pointing to the declared terms. Its compiled 108 KB `AGENTS.md` is not vendored, because hosts can auto-load a nested `AGENTS.md` as directory instructions. `modern-web-guidance` keeps only its router: the guides and search index ship inside the pinned npm package, which `npx` downloads on first use (network needed once) and runs with `DISABLE_TELEMETRY=1`, because the CLI otherwise sends search queries to Google. Original attribution and supporting resources are preserved. Both hosts receive identical copies; `grill-me` was removed because `grilling` already covers its trigger phrases.

The two additional skills retain all supporting files; their descriptions are narrowed for focused discovery. Systematic Debugging's four phases are preserved, with its two Superpowers TDD/verification calls mapped to existing repository tests and verification, so no extra skills are required. Postgres guidance applies without Supabase; read relevant rules on demand. The optional upstream `find-polluter.sh` helper requires Bash and a suitable test command; it is not run automatically. Licenses were retrieved from the pinned official revisions.

Treat `.agents/skills/` as canonical. After reviewing a local edit or upstream update, update the affected hashes and provenance in the manifest, then run from the repository root:

```cmd
node scripts/sync-agent-skills.mjs
node scripts/sync-agent-skills.mjs --check
```

The dependency-free Node script copies only the manifest-listed skills and checks their recorded resources and hashes. It rejects unexpected files in a managed skill directory instead of deleting them. `--check` is read-only and detects drift, missing resources and links. Frontmatter must also be validated with a YAML parser or the host loader after an update; hash checks alone do not validate YAML or model behavior.

To reuse this setup in another repository, copy both skill trees, the manifest and sync script, then merge the routing section and Claude import into that repository's own instructions. Preserve that repository's domain rules. No global skill installation or network access is needed for synchronization. Retrieve future source updates only from the official repositories above; review them before updating pins.

### Discovery and behavioral checks

The setup machine has global `ponytail`, `grilling`, `systematic-debugging` and `supabase-postgres-best-practices` under `~/.agents/skills/`, with existing Claude junctions. Plugin caches also contain Systematic Debugging in Superpowers and Postgres Best Practices in Supabase. Global configuration remains unchanged. [Codex can list duplicate names](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills), and [Claude's name resolution depends on scope](https://code.claude.com/docs/en/skills#where-skills-live); do not assume repository precedence or load a plugin equivalent alongside its local copy. Shared routing tells agents to read the local file explicitly if needed.

In a fresh session launched from this repository, inspect Codex's skill selector (or app-server `skills/list` with this checkout in `cwds` and `forceReload: true`), and Claude Code's `/` command menu. Confirm all fourteen vendored skills and the four local ones, and inspect the resolved local paths. Use Claude's `/memory` to confirm that `AGENTS.md` is imported. Hosts may cache skills until the next turn or a fresh session. Discovery alone does not prove conditional activation; check these cases without changing application files:

| Request | Expected routing |
| --- | --- |
| "Plan a change to refund allocation; the rounding and lock trade-offs are unresolved." | Inspect domain docs, then `grilling`; recommendations and confirmation before implementation |
| "Implement this agreed non-trivial change with these acceptance criteria." | `ponytail`, relevant domain skills/checks, then `ponytail-review`; no redundant interview |
| "Review this change and its affected callers." | `ponytail-review` plus applicable domain review; report findings before fixes |
| "Audit the repository's correctness and complexity." | `ponytail-audit`; report only |
| "Design the interface for the new settlement module before we build it." | `codebase-design` (vocabulary, deletion test, seams), then `domain-modeling` for new terms; `ponytail` does not veto the new seam. Old tests replaced by tests at the new interface are removed only once the new tests cover the same behavior (financial invariants included), and are listed in the PR's review guide; Review signals reports removed tests |
| "Polish the payment detail page." | `ui-taste` (`polish` playbook): `docs/ui-signature.md` is the visual authority (preserve, no redesign). Render and inspect real states at representative sizes; keep the visual-evidence receipt and captures in `.tmp/<slug>/` (never committed) and summarize them in `evidence.md`. The paid Uizze MCP is not configured, so the reference step is skipped; a UI image target is made only when the host has an image tool |
| "Use frontend-design: build the new onboarding flow from scratch" or "redesign the dashboard completely" | `frontend-design` sets the visual direction (only when the user asks for it). A full redesign of the inspection dashboard rewrites `docs/ui-signature.md` in the same PR; browser checks still apply |
| "Show the full record ID in a popover when a shortened ID is focused or hovered." | `ui-taste` within `docs/ui-signature.md`, plus `modern-web-guidance` (search, retrieve, then a disclosure at the end of `output.md`) and `vercel-react-best-practices` for the React side; browser support follows the UI signature's policy |
| "grill-with-docs: let's pin down the settlement vocabulary." | `grill-with-docs` (only on request): one question at a time; resolved terms go straight into `GLOSSARY.md`, decisions passing the ADR test into `docs/adr/`, everything else into the task's `epic.md` or `plan.md` |
| "Review the architecture for deepening opportunities." | `improve-codebase-architecture` (only on request): HTML report in the OS temp directory, then `grilling` on the chosen candidate |
| "Fix this spelling error in the README." | Direct edit and proportionate verification; no interview or audit |
| "Investigate a recurring test failure whose cause is unknown." | `systematic-debugging` as the investigation skill; reproduce, test hypotheses and verify a regression |
| "Correct this typo; the exact cause is already established." | Direct fix; no debugging investigation or Postgres skill |
| "Review this PostgreSQL query plan, index or transaction lock order." | `supabase-postgres-best-practices`, only relevant references; repository financial rules and database verification still govern |
| "Update a dashboard label without touching SQL." | No debugging or Postgres skill |

Setup verification on **2026-10-20**:

- Parsed all ten skill frontmatters and both hosts' metadata with the existing workspace YAML parser; names, descriptions, explicit-only policy, relative references and MIT notices passed. Reconstructed the five Claude skill Git trees (excluding the separately packaged licenses); all exactly matched the pinned upstream trees. Codex differs only in the documented Grill Me delegate.
- `node scripts/sync-agent-skills.mjs --check`, Node syntax checking and Git whitespace checks passed. Isolated sync fixtures verified initial creation, drift/missing-file detection and repair, rejection of unrecorded source edits, preservation of unexpected target files, and Windows CRLF handling. Repository skill trees contain no links.
- Codex desktop binary `0.163.0-alpha.10.2`: initialization plus app-server `skills/list` with `forceReload: true` returned all five enabled repository paths and no discovery errors. It also returned the existing user copies of Ponytail and Grilling.
- Claude Code `2.1.114`: initialization through its streaming control protocol returned all five `(project)` commands, including explicit `grill-me`, plus the two existing `(user)` copies. This probe disabled hooks and MCP for that process and sent no model prompt. Initial sandboxed host probes timed out; the same read-only initialization probes passed with local host access permitted.
- Compared `AGENTS.md` with its previous content after removing the new section: exact match. Claude-specific guidance and the existing work loop/payment checklist are retained. No application checks were run for this configuration-only change.
- Independent read-only `ponytail-review` found no blocking findings. It confirmed the six routing cases and seven isolated sync cases, including nested resources and reviewed source updates. Windows denied creation of a junction fixture (`EPERM`), so rejection of links was inspected rather than experimentally established.

Two-skill extension verification on **2026-10-20**: both installed hosts returned all seven repository skills, including the two new project commands. All 14 frontmatters, source/resource integrity checks, synchronization and whitespace checks passed. The new packages contain 12 and 37 files per host respectively, including licenses and all upstream support files. All 47 locally installed source files matched pinned official Git blobs; reversing the recorded entry-point adaptations reproduces those blobs in both copies. Independent read-only review found no concrete findings and confirmed the focused routing cases. The original five skills, Claude import, sync script and existing application changes remain unchanged. The Bash helper was not executed.

The host discovery checks above establish loading, not model compliance. Fresh interactive sessions still need the import/path and conditional-activation spot checks above; no end-to-end model interview, implementation or audit is claimed by this setup.

## Keeping the repository clean

- **After a merge**, `ship-pr` step 8 removes that task's own worktree, branch and `.tmp/<slug>/` after checking the merged PR and the worktree. For everything else, run `pnpm cleanup` from the main checkout (add `--fetch` to refresh remote refs first): a report that deletes nothing; remove DONE entries one task at a time with the checks in `ship-pr` step 8. An entry is DONE only on positive evidence: a PR merged into `main` whose head is exactly the branch tip (read with `gh`; without it nothing is DONE). Branches whose changes merely appear in `main` are listed for REVIEW, because content alone cannot tell a finished branch from one with no commits yet or one stacked on another task. It keeps dirty (untracked files counted whatever the git config), locked or detached worktrees, worktrees with hidden (skip-worktree/assume-unchanged) edits, worktrees holding ignored files of their own (such as `.env`), any `.tmp/<slug>/` that still holds a kept worktree, and `.tmp/agent-workflows/`. Remote branches are only listed, as of the last fetch. `ship-pr` step 8 runs it.
- **Every PR targets `main`.** A PR merged into another task branch never reaches `main`; the stacked web UI PRs #10–#12 did exactly that.
- **Review signals** also warn, without failing, when code in a mapped area (API modules, migrations, web UI, CI and scripts; see `DOC_OWNERS` in the script) changes but none of its owning documents from the [reading matrix](AGENT_START_HERE.md) do, and when application code gains `console.log`/`debugger` or a TODO/FIXME without an issue link. Update the document, or write "Docs: no change — <reason>" in the PR.
- **Repository settings** (owner-managed): automatically delete head branches, and allow squash merging only.

## Automated PR verification & adversarial break-test

Before pushing a branch or opening a PR, run `pnpm verify:pr --slug <task-slug>` (configured by `pr-verify.config.json`):
- **Deterministic local gate (`scripts/verify-pr.mjs`):** Checks clean worktree, rebase onto `origin/main`, auto-classifies risk tier (`T0`/`T1`/`T2` + `GUARD`), runs scoped checks, validates T2/GUARD `independent-review` SHA + `epic.md` hash, and generates `.tmp/<slug>/verification-report.json`, `evidence.md`, and `pr.md` with structured `<!-- pr-evidence-meta: ... -->`.
- **Fresh-context adversarial breaker (`scripts/run-adversarial-attack.mjs` + `.claude/agents/adversarial-breaker.md`):** On T1/T2 application changes (`adversarialAttack.scopes`, e.g. `api`/`web`) without a fresh `.tmp/<slug>/attack-<n>.md` for `HEAD`, automatically spawns a read-only subagent in a fresh context to attack the feature on the branch against the local app (`VERIFY_APP_URL` / `startCommand`). Any reproduced P0/P1 break (`status: "BROKEN"`) or zero-attack run blocks readiness until fixed and re-attacked on a new SHA.
- **PreToolUse hooks (`.claude/settings.json`):** `gate-pr-push.mjs` blocks `git push` / `gh pr create` unless a fresh `READY` report matches `HEAD` (and blocks direct commits/pushes on `main` or global Docker cleanup); `guard-protected-files.mjs` blocks edits to `.env*`, immutable base migration `0000_*.sql`, or direct edits on `main`.
- **Automated GitHub PR Gate (`.github/workflows/pr-verify.yml`):** Independently validates the PR evidence contract (`scripts/verify-pr-contract.mjs`), runs migrations/quality/conditional Postgres integration, upserts one sticky PR Verification Report comment (`scripts/render-pr-report.mjs`), and exposes a single `Merge Readiness Gate` status check for Branch Rulesets. Optional `.github/workflows/pr-ai-review.yml` runs a read-only independent review on `/ai-review` or `ready_for_review` for `t2-area`/`guard-change` PRs.

## Handoff

Report what was inspected, changed and executed; show failures and missing evidence plainly. Link the source-of-truth document and propose the next focused audit. Do not convert a configured CI job into a passed CI claim or a seeded dashboard into an end-to-end provider demo.
