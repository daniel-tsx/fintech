#!/usr/bin/env node
// Claude Code PreToolUse (Bash) deterministic hook.
// Blocks:
//  1) Direct pushes or commits to main/master
//  2) Global destructive Docker cleanup (docker system prune / volume rm)
//  3) `git push` or `gh pr create` without a fresh READY verification-report.json matching HEAD.
// Exit 0 = allow, Exit 2 = hard block (stderr returned to the agent).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../../scripts/lib/pr-verify-shared.mjs';

const PUSH_OR_PR = /\bgit\s+push\b|\bgh\s+pr\s+create\b|\bgh\s+api\b[^\n]*\/pulls\b/;
const DESTRUCTIVE_DOCKER = /\bdocker\s+(?:system|volume|builder)\s+prune\b|\bdocker\s+volume\s+rm\b/;
const PUSH_TO_MAIN = /\bgit\s+push\b[^\n]*\b(?:main|master)\b/;
const GIT_COMMIT = /\bgit\s+commit\b/;

export function evaluateBashCommand(command, repoRoot) {
  const cmd = String(command ?? '').trim();
  if (!cmd) return { allowed: true };

  if (DESTRUCTIVE_DOCKER.test(cmd)) {
    return {
      allowed: false,
      reason: 'Blocked by hook: global Docker cleanup is forbidden; use isolated run-owned resources.',
    };
  }

  let branch = null;
  let headSha = null;
  try {
    branch = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    headSha = runGit(repoRoot, ['rev-parse', 'HEAD']);
  } catch {
    // Not inside a git repository; nothing to gate.
    return { allowed: true };
  }

  if ((branch === 'main' || branch === 'master') && (GIT_COMMIT.test(cmd) || PUSH_OR_PR.test(cmd))) {
    return {
      allowed: false,
      reason: `Blocked by hook: direct commit/push on protected branch "${branch}" is forbidden. Use a task branch/worktree.`,
    };
  }

  if (PUSH_TO_MAIN.test(cmd)) {
    return {
      allowed: false,
      reason: 'Blocked by hook: pushing directly to main/master is forbidden.',
    };
  }

  if (!PUSH_OR_PR.test(cmd)) {
    return { allowed: true };
  }

  // Must have clean working tree before pushing/creating PR.
  const dirty = runGit(repoRoot, ['status', '--porcelain']);
  if (dirty.length > 0) {
    return {
      allowed: false,
      reason: 'Blocked by hook: working tree has uncommitted changes. Commit and run `pnpm verify:pr` first.',
    };
  }

  // Find a fresh READY verification report for current branch and HEAD.
  const tmpDir = join(repoRoot, '.tmp');
  if (!existsSync(tmpDir)) {
    return {
      allowed: false,
      reason: 'Blocked by hook: no .tmp/<slug>/verification-report.json found. Run `pnpm verify:pr --slug <slug>` first.',
    };
  }

  let matchedReport = null;
  for (const entry of readdirSync(tmpDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const reportPath = join(tmpDir, entry.name, 'verification-report.json');
    if (!existsSync(reportPath)) continue;
    try {
      const data = JSON.parse(readFileSync(reportPath, 'utf8'));
      if (data.branch === branch) {
        if (!matchedReport || String(data.generatedAt) > String(matchedReport.generatedAt)) {
          matchedReport = data;
        }
      }
    } catch {
      // Ignore malformed reports; fail closed if none valid.
    }
  }

  if (!matchedReport) {
    return {
      allowed: false,
      reason: `Blocked by hook: no verification-report.json found for branch "${branch}". Run \`pnpm verify:pr --slug <slug>\` before pushing.`,
    };
  }

  if (matchedReport.headSha !== headSha) {
    return {
      allowed: false,
      reason: `Blocked by hook: verification report is stale (verified ${matchedReport.headSha?.slice(0, 12)}, current HEAD is ${headSha.slice(0, 12)}). Re-run \`pnpm verify:pr --slug ${matchedReport.slug}\`.`,
    };
  }

  if (matchedReport.verdict !== 'READY') {
    return {
      allowed: false,
      reason: `Blocked by hook: verification verdict is ${matchedReport.verdict} (${(matchedReport.blockers ?? []).join('; ')}). Resolve blockers and re-run \`pnpm verify:pr --slug ${matchedReport.slug}\`.`,
    };
  }

  return { allowed: true };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) process.exit(0);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const command = payload?.tool_input?.command ?? '';
  const repoRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const result = evaluateBashCommand(command, repoRoot);
  if (!result.allowed) {
    console.error(result.reason);
    process.exit(2);
  }
  process.exit(0);
}
