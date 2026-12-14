#!/usr/bin/env node
// Claude Code PreToolUse (Edit|Write) deterministic hook.
// Blocks edits to protected files (.env*, immutable migrations in pr-verify.config.json)
// and blocks code edits while directly checked out on main/master.
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, runGit } from '../../scripts/lib/pr-verify-shared.mjs';

export function evaluateFileEdit(targetPath, repoRoot, configPath) {
  if (!targetPath) return { allowed: true };

  const absTarget = resolve(repoRoot, targetPath);
  const relTarget = relative(repoRoot, absTarget).replaceAll('\\', '/');

  // Always block .env files regardless of config.
  if (/(^|\/)\.env($|\..+)/i.test(relTarget) && !/\.env\.example$/i.test(relTarget)) {
    return {
      allowed: false,
      reason: `Blocked by hook: editing secret env file "${relTarget}" is forbidden.`,
    };
  }

  try {
    const config = loadConfig(repoRoot, configPath);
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
    const branch = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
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
    process.exit(0);
  }

  const targetPath = payload?.tool_input?.file_path ?? payload?.tool_input?.path ?? '';
  const repoRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const result = evaluateFileEdit(targetPath, repoRoot);
  if (!result.allowed) {
    console.error(result.reason);
    process.exit(2);
  }
  process.exit(0);
}
