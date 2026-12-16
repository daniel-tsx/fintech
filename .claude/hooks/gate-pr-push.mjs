#!/usr/bin/env node
// Claude Code PreToolUse (Bash) deterministic hook.
// Blocks:
//  1) Direct pushes or commits to main/master
//  2) Global destructive Docker cleanup (docker system prune / volume rm)
//  3) `git push` or `gh pr create` without a fresh READY verification-report.json matching HEAD.
// Exit 0 = allow, Exit 2 = hard block (stderr returned to the agent).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCommonRepoRoot, runGit } from '../../scripts/lib/pr-verify-shared.mjs';

const GIT_PREFIX = String.raw`\bgit(?:\s+(?:-[cC]\s+(?:"[^"]+"|'[^']+'|\S+)|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)|--no-pager|-p|--bare))*`;
const GIT_PUSH_RE = new RegExp(`${GIT_PREFIX}\\s+push\\b`, 'i');
const GIT_COMMIT_RE = new RegExp(`${GIT_PREFIX}\\s+commit\\b`, 'i');
const PUSH_OR_PR_RE = new RegExp(
  `${GIT_PREFIX}\\s+push\\b|\\bgh\\s+pr\\s+create\\b|\\bgh\\s+api\\b[^\\n]*\\/pulls\\b`,
  'i'
);
const DESTRUCTIVE_DOCKER =
  /\bdocker\s+(?:system|volume|builder)\s+prune\b|\bdocker\s+volume\s+rm\b/i;

function normalizeCommand(command) {
  return String(command ?? '')
    .replace(/\\\r?\n/g, ' ')
    .trim();
}

function pushesToMainBranch(cmd) {
  // Inspect each `git ... push ...` segment (up to command separator) for a standalone main/master refspec token.
  // Allows feature branches like `feat/main-dashboard` while blocking `main`, `HEAD:main`, `+refs/heads/main`, etc.
  const segRe = new RegExp(`${GIT_PREFIX}\\s+push\\b([^;&|\\n]*)`, 'gi');
  for (const m of cmd.matchAll(segRe)) {
    const tokens = m[1].trim().split(/\s+/).filter(Boolean);
    for (const rawToken of tokens) {
      const token = rawToken.replace(/^['"]|['"]$/g, '');
      if (token.startsWith('-')) continue;
      if (/^(?:[+~^]?[^:\s]*:)?(?:refs\/heads\/)?(?:main|master)$/i.test(token)) {
        return true;
      }
    }
  }
  return false;
}

function resolveGitTargetDir(cmd, defaultRepoRoot) {
  const m = cmd.match(/\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (!m) return defaultRepoRoot;
  const candidate = resolve(defaultRepoRoot, m[1] ?? m[2] ?? m[3]);
  return existsSync(candidate) ? candidate : defaultRepoRoot;
}

export function evaluateBashCommand(command, repoRoot) {
  const cmd = normalizeCommand(command);
  if (!cmd) return { allowed: true };

  if (DESTRUCTIVE_DOCKER.test(cmd)) {
    return {
      allowed: false,
      reason: 'Blocked by hook: global Docker cleanup is forbidden; use isolated run-owned resources.',
    };
  }

  const effectiveRepoRoot = resolveGitTargetDir(cmd, repoRoot);

  let branch = null;
  let headSha = null;
  try {
    branch = runGit(effectiveRepoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    headSha = runGit(effectiveRepoRoot, ['rev-parse', 'HEAD']);
  } catch {
    // Not inside a git repository; nothing to gate.
    return { allowed: true };
  }

  if (
    (branch === 'main' || branch === 'master') &&
    (GIT_COMMIT_RE.test(cmd) || PUSH_OR_PR_RE.test(cmd))
  ) {
    return {
      allowed: false,
      reason: `Blocked by hook: direct commit/push on protected branch "${branch}" is forbidden. Use a task branch/worktree.`,
    };
  }

  if (GIT_PUSH_RE.test(cmd) && pushesToMainBranch(cmd)) {
    return {
      allowed: false,
      reason: 'Blocked by hook: pushing directly to main/master is forbidden.',
    };
  }

  if (!PUSH_OR_PR_RE.test(cmd)) {
    return { allowed: true };
  }

  // Must have clean working tree before pushing/creating PR.
  const dirty = runGit(effectiveRepoRoot, ['status', '--porcelain']);
  if (dirty.length > 0) {
    return {
      allowed: false,
      reason: 'Blocked by hook: working tree has uncommitted changes. Commit and run `pnpm verify:pr` first.',
    };
  }

  // Find a fresh READY verification report for current branch and HEAD (shared across worktrees).
  const commonRoot = resolveCommonRepoRoot(effectiveRepoRoot);
  const tmpDir = join(commonRoot, '.tmp');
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
    console.error('Blocked by hook: could not parse PreToolUse hook payload JSON.');
    process.exit(2);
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
