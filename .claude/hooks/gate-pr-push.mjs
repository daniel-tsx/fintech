#!/usr/bin/env node
// Claude Code PreToolUse (Bash) deterministic hook.
// Blocks:
//  1) Direct pushes or commits to main/master
//  2) Global destructive Docker cleanup (docker system prune / volume rm)
//  3) `git push` or `gh pr create` without a fresh READY verification-report.json matching HEAD.
// Exit 0 = allow, Exit 2 = hard block (stderr returned to the agent).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../../scripts/lib/pr-verify-shared.mjs';

function normalizeCommand(command) {
  return String(command ?? '')
    .replace(/\\\r?\n/g, ' ')
    .trim();
}

// Quote-aware tokenizer that splits a shell command into ordered action items:
// { type: 'push_scope' | 'pop_scope' } for subshells `( ... )` and { type: 'cmd', tokens: string[] }.
// Strings inside quotes (e.g. `git commit -m "gate git push"`) stay intact as single argument tokens
// and never trigger command detection on message text.
function parseCommandItems(command) {
  const cmd = normalizeCommand(command);
  const items = [];
  let tokens = [];
  let buf = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const flushToken = () => {
    if (hasToken) {
      tokens.push(buf);
      buf = '';
      hasToken = false;
    }
  };
  const flushCmd = () => {
    flushToken();
    if (tokens.length > 0) {
      items.push({ type: 'cmd', tokens });
      tokens = [];
    }
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else buf += ch;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === '\\' && i + 1 < cmd.length && '"\\$`'.includes(cmd[i + 1])) {
        buf += cmd[++i];
      } else {
        buf += ch;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      const next = cmd[i + 1];
      if (' \t"\'\\;&|()$'.includes(next)) {
        buf += next;
        hasToken = true;
        i++;
        continue;
      }
    }

    // Handle subshells and `$(...)` command substitutions as isolated scopes.
    if (ch === '$' && cmd[i + 1] === '(') {
      flushCmd();
      items.push({ type: 'push_scope' });
      i++;
      continue;
    }
    if (ch === '(') {
      flushCmd();
      items.push({ type: 'push_scope' });
      continue;
    }
    if (ch === ')') {
      flushCmd();
      items.push({ type: 'pop_scope' });
      continue;
    }
    if (ch === '{' || ch === '}') {
      flushCmd();
      continue;
    }

    // Command separators outside quotes.
    if (ch === ';' || ch === '\n' || ch === '\r') {
      flushCmd();
      continue;
    }
    if ((ch === '&' || ch === '|') && cmd[i + 1] === ch) {
      flushCmd();
      i++;
      continue;
    }
    if (ch === '|' || ch === '&') {
      flushCmd();
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }

    buf += ch;
    hasToken = true;
  }
  flushCmd();
  return items;
}

function unwrapCommandTokens(rawTokens) {
  let i = 0;
  while (i < rawTokens.length) {
    const t = rawTokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++;
      continue;
    }
    if (t === 'command' || t === 'builtin') {
      i++;
      continue;
    }
    if (t === 'env') {
      i++;
      while (i < rawTokens.length) {
        if (rawTokens[i] === '-u' || rawTokens[i] === '--unset') {
          i += 2;
        } else if (rawTokens[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[i])) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  return rawTokens.slice(i);
}

// Parse global git options strictly BEFORE the subcommand (`-C` case-sensitively and cumulatively,
// `-c` skipped with its value, `--git-dir` resolved before `--work-tree` overrides cwd).
function parseGitInvocation(tokens, baseDir) {
  let cwdDir = baseDir;
  let gitDir = null;
  let workTree = null;
  let i = 1;

  while (i < tokens.length) {
    const t = tokens[i];
    if (t === '-C' && i + 1 < tokens.length) {
      const next = resolve(cwdDir, tokens[i + 1]);
      if (existsSync(next)) cwdDir = next;
      i += 2;
      continue;
    }
    if (t.startsWith('-C') && t.length > 2) {
      const next = resolve(cwdDir, t.slice(2));
      if (existsSync(next)) cwdDir = next;
      i++;
      continue;
    }
    if ((t === '-c' || t === '--config-env' || t === '--namespace' || t === '--super-prefix') && i + 1 < tokens.length) {
      i += 2;
      continue;
    }
    if (t.startsWith('-c') || t.startsWith('--config-env=') || t.startsWith('--namespace=') || t.startsWith('--super-prefix=')) {
      i++;
      continue;
    }
    if (t === '--git-dir' && i + 1 < tokens.length) {
      gitDir = resolve(cwdDir, tokens[i + 1]);
      i += 2;
      continue;
    }
    if (t.startsWith('--git-dir=')) {
      gitDir = resolve(cwdDir, t.slice('--git-dir='.length));
      i++;
      continue;
    }
    if (t === '--work-tree' && i + 1 < tokens.length) {
      workTree = resolve(cwdDir, tokens[i + 1]);
      i += 2;
      continue;
    }
    if (t.startsWith('--work-tree=')) {
      workTree = resolve(cwdDir, t.slice('--work-tree='.length));
      i++;
      continue;
    }
    if (t.startsWith('-')) {
      i++;
      continue;
    }
    // First non-option token is the git subcommand!
    return {
      subcommand: t.toLowerCase(),
      subArgs: tokens.slice(i + 1),
      cwdDir,
      gitDir,
      workTree,
    };
  }
  return { subcommand: null, subArgs: [], cwdDir, gitDir, workTree };
}

function pushesToMainRefspec(subArgs) {
  let skipNext = false;
  for (const token of subArgs) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token === '--') continue;
    if (token === '-o' || token === '--push-option' || token === '--repo' || token === '--receive-pack') {
      skipNext = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    if (/^(?:[+~^]?[^:\s]*:)?(?:refs\/heads\/)?(?:main|master)$/i.test(token)) {
      return true;
    }
  }
  return false;
}

function isMutatingGhApiPulls(tokens) {
  const args = tokens.slice(2);
  let touchesPulls = false;
  let isMutating = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (/\/pulls(?:$|[/?#])/i.test(t) && !t.startsWith('-')) {
      touchesPulls = true;
    }
    if (t === '-X' || t === '--method') {
      const method = String(args[i + 1] ?? '').toUpperCase();
      if (['POST', 'PUT', 'PATCH'].includes(method)) isMutating = true;
      i++;
    } else if (/^(?:-X|--method=)(?:POST|PUT|PATCH)$/i.test(t)) {
      isMutating = true;
    } else if (
      t === '-f' ||
      t === '-F' ||
      t === '--field' ||
      t === '--raw-field' ||
      t === '--input' ||
      /^(?:-[fF]|--(?:field|raw-field|input)=)/.test(t)
    ) {
      isMutating = true;
    }
  }
  return touchesPulls && isMutating;
}

function isDestructiveDocker(tokens) {
  const sub = String(tokens[1] ?? '').toLowerCase();
  const action = String(tokens[2] ?? '').toLowerCase();
  if ((sub === 'system' || sub === 'volume' || sub === 'builder') && action === 'prune') {
    return true;
  }
  if (sub === 'volume' && action === 'rm') {
    return true;
  }
  return false;
}

function runGitTarget(cwdDir, gitDir, workTree, args, needsWorkTree = false) {
  const prefix = [];
  if (gitDir) prefix.push(`--git-dir=${gitDir}`);
  if (workTree) prefix.push(`--work-tree=${workTree}`);
  else if (gitDir && needsWorkTree) prefix.push(`--work-tree=${cwdDir}`);
  return runGit(cwdDir, [...prefix, ...args]);
}

export function evaluateBashCommand(command, repoRoot) {
  const items = parseCommandItems(command);
  if (items.length === 0) return { allowed: true };

  let currentDir = repoRoot;
  const dirStack = [];

  for (const item of items) {
    if (item.type === 'push_scope') {
      dirStack.push(currentDir);
      continue;
    }
    if (item.type === 'pop_scope') {
      if (dirStack.length > 0) currentDir = dirStack.pop();
      continue;
    }

    const tokens = unwrapCommandTokens(item.tokens);
    if (tokens.length === 0) continue;
    const bin = tokens[0].toLowerCase();

    if (bin === 'docker' && isDestructiveDocker(tokens)) {
      return {
        allowed: false,
        reason: 'Blocked by hook: global Docker cleanup is forbidden; use isolated run-owned resources.',
      };
    }

    if (bin === 'cd' || bin === 'pushd' || bin === 'set-location') {
      const dirArg = tokens
        .slice(1)
        .find((t) => t !== '/d' && t !== '-Path' && t !== '-LiteralPath' && !t.startsWith('-'));
      if (dirArg) {
        const nextDir = resolve(currentDir, dirArg);
        if (existsSync(nextDir)) currentDir = nextDir;
      }
      continue;
    }

    let isCommit = false;
    let isPush = false;
    let isPushOrPr = false;
    let gitCtx = { cwdDir: currentDir, gitDir: null, workTree: null, subArgs: [] };

    if (bin === 'git' || bin === 'git.exe') {
      const parsed = parseGitInvocation(tokens, currentDir);
      gitCtx = parsed;
      isCommit = parsed.subcommand === 'commit';
      isPush = parsed.subcommand === 'push';
      isPushOrPr = isPush;
    } else if (bin === 'gh' || bin === 'gh.exe') {
      const sub1 = String(tokens[1] ?? '').toLowerCase();
      const sub2 = String(tokens[2] ?? '').toLowerCase();
      if (sub1 === 'pr' && sub2 === 'create') {
        isPushOrPr = true;
      } else if (sub1 === 'api' && isMutatingGhApiPulls(tokens)) {
        isPushOrPr = true;
      }
    }

    if (!isCommit && !isPushOrPr) continue;

    let branch = null;
    let headSha = null;
    let commonDir = null;
    try {
      branch = runGitTarget(gitCtx.cwdDir, gitCtx.gitDir, gitCtx.workTree, [
        'rev-parse',
        '--abbrev-ref',
        'HEAD',
      ]);
      headSha = runGitTarget(gitCtx.cwdDir, gitCtx.gitDir, gitCtx.workTree, ['rev-parse', 'HEAD']);
      commonDir = runGitTarget(gitCtx.cwdDir, gitCtx.gitDir, gitCtx.workTree, [
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      ]);
    } catch {
      // Not inside a git repository; nothing to gate for this command.
      continue;
    }

    if (branch === 'main' || branch === 'master') {
      return {
        allowed: false,
        reason: `Blocked by hook: direct commit/push on protected branch "${branch}" is forbidden. Use a task branch/worktree.`,
      };
    }

    if (isPush && pushesToMainRefspec(gitCtx.subArgs)) {
      return {
        allowed: false,
        reason: 'Blocked by hook: pushing directly to main/master is forbidden.',
      };
    }

    if (!isPushOrPr) continue;

    // Must have clean working tree before pushing/creating PR.
    const dirty = runGitTarget(gitCtx.cwdDir, gitCtx.gitDir, gitCtx.workTree, ['status', '--porcelain'], true);
    if (dirty.length > 0) {
      return {
        allowed: false,
        reason: 'Blocked by hook: working tree has uncommitted changes. Commit and run `pnpm verify:pr` first.',
      };
    }

    // Find a fresh READY verification report for current branch and HEAD (shared across worktrees).
    const commonRoot = commonDir ? dirname(commonDir) : gitCtx.cwdDir;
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
