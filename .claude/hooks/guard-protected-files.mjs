#!/usr/bin/env node
// Claude Code PreToolUse (Edit|Write) deterministic hook.
// Blocks edits to protected files (.env*, immutable migrations in pr-verify.config.json)
// and blocks code edits while directly checked out on main/master.
import { existsSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveCommonRepoRoot, runGit } from '../../scripts/lib/pr-verify-shared.mjs';

function findNearestExistingDir(filePath) {
  let dir = dirname(filePath);
  while (dir && !existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return existsSync(dir) ? dir : null;
}

function resolveTargetGitRoot(absTarget) {
  const existingDir = findNearestExistingDir(absTarget);
  if (!existingDir) return null;
  try {
    const topLevel = runGit(existingDir, ['rev-parse', '--show-toplevel']);
    if (topLevel) return resolve(topLevel);
  } catch {
    // Target is outside any git repository.
  }
  return null;
}

export function evaluateFileEdit(targetPath, repoRoot, configPath) {
  if (!targetPath) return { allowed: true };

  const absTarget = resolve(repoRoot, targetPath);
  // Resolve the target file's own git worktree root so edits inside `.tmp/<slug>/worktree/` or
  // `.claude/worktrees/<slug>/` evaluate protectedEditPaths and branch guards against that worktree,
  // while files outside any git repository (e.g. OS temp files) are not blocked by `main`.
  const targetGitRoot = resolveTargetGitRoot(absTarget);
  const relTarget = relative(targetGitRoot ?? repoRoot, absTarget).replaceAll('\\', '/');

  // Always block .env files regardless of config or git membership.
  if (/(^|\/)\.env($|\..+)/i.test(relTarget) && !/\.env\.example$/i.test(relTarget)) {
    return {
      allowed: false,
      reason: `Blocked by hook: editing secret env file "${relTarget}" is forbidden.`,
    };
  }

  if (!targetGitRoot) {
    return { allowed: true };
  }

  try {
    const configRoot = existsSync(resolve(targetGitRoot, 'pr-verify.config.json'))
      ? targetGitRoot
      : resolveCommonRepoRoot(targetGitRoot);
    const config = loadConfig(configRoot, configPath);
    for (const re of config.protectedEditPaths) {
      if (re.test(relTarget) && !/\.env\.example$/i.test(relTarget)) {
        return {
          allowed: false,
          reason: `Blocked by hook: "${relTarget}" matches protectedEditPaths (${re}). Create a new forward migration or edit an allowed file.`,
        };
      }
    }
  } catch {
    // If no config present, keep baseline .env protection.
  }

  try {
    const branch = runGit(targetGitRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if ((branch === 'main' || branch === 'master') && !relTarget.startsWith('.tmp/')) {
      return {
        allowed: false,
        reason: `Blocked by hook: editing "${relTarget}" directly on "${branch}" is forbidden. Create a task branch/worktree first.`,
      };
    }
  } catch {
    // Non-git directory.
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

  const targetPath = payload?.tool_input?.file_path ?? payload?.tool_input?.path ?? '';
  const repoRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const result = evaluateFileEdit(targetPath, repoRoot);
    if (!result.allowed) {
      console.error(result.reason);
      process.exit(2);
    }
    process.exit(0);
  } catch (err) {
    console.error(`Blocked by hook: unexpected error evaluating file edit (${err.message}).`);
    process.exit(2);
  }
}
