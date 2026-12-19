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
  // POSIX sh line continuation removes backslash + newline without injecting a space
  // so split tokens like `git pu\\\nsh` reassemble cleanly.
  return String(command ?? '')
    .replace(/\\\r?\n/g, '')
    .trim();
}

// Quote-aware tokenizer that splits a shell command into ordered action items:
// { type: 'push_scope' | 'pop_scope' } for subshells `( ... )` / command substitutions `$(...)` / `` `...` ``
// and { type: 'cmd', tokens: string[] }.
// Plain quoted strings (e.g. `git commit -m "gate git push"`) stay intact as single argument tokens,
// while executable substitutions inside double quotes (`"$(git push ...)"`) or backticks are extracted and checked.
function findMatchingParen(str, startIdx) {
  let depth = 1;
  let inS = false;
  let inD = false;
  for (let j = startIdx; j < str.length; j++) {
    const c = str[j];
    if (inS) {
      if (c === "'") inS = false;
      continue;
    }
    if (inD) {
      if (c === '\\') {
        j++;
        continue;
      }
      if (c === '"') inD = false;
      continue;
    }
    if (c === '\\') {
      j++;
      continue;
    }
    if (c === "'") {
      inS = true;
      continue;
    }
    if (c === '"') {
      inD = true;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return str.length;
}

function findMatchingBacktick(str, startIdx) {
  for (let j = startIdx; j < str.length; j++) {
    if (str[j] === '\\') {
      j++;
      continue;
    }
    if (str[j] === '`') return j;
  }
  return str.length;
}

function parseCommandItems(command) {
  const cmd = normalizeCommand(command);
  const items = [];
  const embedded = [];
  let tokens = [];
  let buf = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let skipRedirectTarget = false;

  const flushToken = () => {
    if (hasToken) {
      if (!skipRedirectTarget) {
        tokens.push(buf);
      }
      buf = '';
      hasToken = false;
      skipRedirectTarget = false;
    }
  };
  const flushCmd = () => {
    flushToken();
    skipRedirectTarget = false;
    // Emit embedded `$(...)` / backtick substitutions BEFORE the outer command (matching POSIX evaluation order).
    if (embedded.length > 0) {
      items.push(...embedded);
      embedded.length = 0;
    }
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
      } else if (ch === '$' && cmd[i + 1] === '(') {
        const end = findMatchingParen(cmd, i + 2);
        const inner = cmd.slice(i + 2, end);
        embedded.push({ type: 'push_scope' }, ...parseCommandItems(inner), { type: 'pop_scope' });
        buf += cmd.slice(i, end + 1);
        i = end;
      } else if (ch === '`') {
        const end = findMatchingBacktick(cmd, i + 1);
        const inner = cmd.slice(i + 1, end);
        embedded.push({ type: 'push_scope' }, ...parseCommandItems(inner), { type: 'pop_scope' });
        buf += cmd.slice(i, end + 1);
        i = end;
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

    // Handle backtick and `$(...)` command substitutions outside single quotes.
    if (ch === '`') {
      const end = findMatchingBacktick(cmd, i + 1);
      const inner = cmd.slice(i + 1, end);
      embedded.push({ type: 'push_scope' }, ...parseCommandItems(inner), { type: 'pop_scope' });
      buf += cmd.slice(i, end + 1);
      hasToken = true;
      i = end;
      continue;
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      const end = findMatchingParen(cmd, i + 2);
      const inner = cmd.slice(i + 2, end);
      embedded.push({ type: 'push_scope' }, ...parseCommandItems(inner), { type: 'pop_scope' });
      buf += cmd.slice(i, end + 1);
      hasToken = true;
      i = end;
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
    // Only treat `{` / `}` as command-group separators when standalone (NOT inside `${VAR}` or `a{b,c}`).
    if ((ch === '{' || ch === '}') && !hasToken) {
      const next = cmd[i + 1];
      if (!next || /[\s;&|()]/.test(next)) {
        flushCmd();
        continue;
      }
    }

    // Skip POSIX shell comments starting with unquoted `#` at token start so apostrophes/quotes
    // inside comments never swallow subsequent lines.
    if (!hasToken && ch === '#') {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n' && cmd[i + 1] !== '\r') {
        i++;
      }
      continue;
    }

    // Handle Bash `&>` / `&>>` redirections BEFORE the `&` command-separator check.
    if (ch === '&' && cmd[i + 1] === '>') {
      flushToken();
      i++; // advance onto `>`
      while (i + 1 < cmd.length && '><&'.includes(cmd[i + 1])) {
        i++;
      }
      skipRedirectTarget = true;
      continue;
    }

    // Handle unspaced/spaced redirections (`git>/dev/null`, `>|/dev/null`, `2>&1`, `>> file`) outside quotes.
    if (ch === '>' || ch === '<') {
      if (hasToken && /^[0-9]+$/.test(buf)) {
        // Leading file descriptor digit (e.g. `2>`): discard fd rather than keeping it as an argument.
        buf = '';
        hasToken = false;
      } else {
        flushToken();
      }
      if (ch === '>' && cmd[i + 1] === '|') {
        i++; // POSIX clobber redirection `>|`
      } else {
        while (i + 1 < cmd.length && '><&'.includes(cmd[i + 1])) {
          i++;
        }
      }
      skipRedirectTarget = true;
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
  const envVars = {};
  let chdir = null;
  let i = 0;
  while (i < rawTokens.length) {
    const t = rawTokens[i];
    const eqIdx = t.indexOf('=');
    if (eqIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(t.slice(0, eqIdx))) {
      envVars[t.slice(0, eqIdx)] = t.slice(eqIdx + 1);
      i++;
      continue;
    }
    if (t === 'command' || t === 'builtin') {
      i++;
      while (i < rawTokens.length) {
        const ct = rawTokens[i];
        if (ct === '--') {
          i++;
          break;
        }
        if (/^-[pvV]+$/.test(ct)) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    if (t === 'env') {
      i++;
      while (i < rawTokens.length) {
        const et = rawTokens[i];
        const eEq = et.indexOf('=');
        if (et === '--') {
          i++;
          break;
        }
        if (et === '-C' || et === '--chdir') {
          chdir = rawTokens[i + 1] ?? chdir;
          i += 2;
        } else if (et.startsWith('--chdir=')) {
          chdir = et.slice('--chdir='.length);
          i++;
        } else if (et === '-u' || et === '--unset' || et === '-S' || et === '--split-string') {
          i += 2;
        } else if (eEq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(et.slice(0, eEq))) {
          envVars[et.slice(0, eEq)] = et.slice(eEq + 1);
          i++;
        } else if (et.startsWith('-')) {
          i++;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  return { tokens: rawTokens.slice(i), envVars, chdir };
}

function hasShellExpansion(val) {
  return typeof val === 'string' && /[$`%]/.test(val);
}

// Parse global git options strictly BEFORE the subcommand (`-C` case-sensitively and cumulatively,
// `-c` skipped with its value, `--git-dir` resolved before `--work-tree` overrides cwd).
function parseGitInvocation(tokens, baseDir, envVars = {}) {
  let cwdDir = baseDir;
  let gitDir = envVars.GIT_DIR ? resolve(baseDir, envVars.GIT_DIR) : null;
  let workTree = envVars.GIT_WORK_TREE ? resolve(baseDir, envVars.GIT_WORK_TREE) : null;
  let dynamicTarget =
    hasShellExpansion(envVars.GIT_DIR) || hasShellExpansion(envVars.GIT_WORK_TREE);
  let i = 1;

  while (i < tokens.length) {
    const t = tokens[i];
    if (t === '-C' && i + 1 < tokens.length) {
      const arg = tokens[i + 1];
      if (hasShellExpansion(arg)) dynamicTarget = true;
      else {
        const next = resolve(cwdDir, arg);
        if (existsSync(next)) cwdDir = next;
      }
      i += 2;
      continue;
    }
    if (t.startsWith('-C') && t.length > 2) {
      const arg = t.slice(2);
      if (hasShellExpansion(arg)) dynamicTarget = true;
      else {
        const next = resolve(cwdDir, arg);
        if (existsSync(next)) cwdDir = next;
      }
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
      const arg = tokens[i + 1];
      if (hasShellExpansion(arg)) dynamicTarget = true;
      else gitDir = resolve(cwdDir, arg);
      i += 2;
      continue;
    }
    if (t.startsWith('--git-dir=')) {
      const arg = t.slice('--git-dir='.length);
      if (hasShellExpansion(arg)) dynamicTarget = true;
      else gitDir = resolve(cwdDir, arg);
      i++;
      continue;
    }
    if (t === '--work-tree' && i + 1 < tokens.length) {
      const arg = tokens[i + 1];
      if (hasShellExpansion(arg)) dynamicTarget = true;
      else workTree = resolve(cwdDir, arg);
      i += 2;
      continue;
    }
    if (t.startsWith('--work-tree=')) {
      const arg = t.slice('--work-tree='.length);
      if (hasShellExpansion(arg)) dynamicTarget = true;
      else workTree = resolve(cwdDir, arg);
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
      dynamicTarget,
    };
  }
  return { subcommand: null, subArgs: [], cwdDir, gitDir, workTree, dynamicTarget };
}

function inspectPushRefspecs(subArgs) {
  let skipNext = false;
  let pushesMain = false;
  let hasDynamicRefspec = false;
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
    if (token === '--all' || token === '--branches' || token === '--mirror') {
      pushesMain = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    if (
      /^[+~^]?(?:[^:\s]*:)?(?:(?:refs\/)?heads\/)?(?:main|master)$/i.test(token) ||
      token.includes('*')
    ) {
      pushesMain = true;
    }
    if (hasShellExpansion(token)) {
      hasDynamicRefspec = true;
    }
  }
  return { pushesMain, hasDynamicRefspec };
}

function isBranchSwitchingCheckout(subArgs) {
  // Any `git checkout` creating a branch (including attached `-bfoo`/`-Bfoo`) or without `--` pathspec separation can switch HEAD/branch.
  let hasDoubleDash = false;
  for (const t of subArgs) {
    if (t === '--') {
      hasDoubleDash = true;
      break;
    }
    if (
      t === '-b' ||
      t === '-B' ||
      t.startsWith('-b') ||
      t.startsWith('-B') ||
      t === '--orphan' ||
      t === '--detach'
    ) {
      return true;
    }
  }
  return !hasDoubleDash;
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

const HEAD_MUTATING_GIT_SUBCOMMANDS = new Set([
  'commit',
  'rebase',
  'merge',
  'cherry-pick',
  'revert',
  'reset',
  'am',
  'pull',
  'switch',
]);

export function evaluateBashCommand(command, repoRoot) {
  const items = parseCommandItems(command);
  if (items.length === 0) return { allowed: true };

  let currentDir = repoRoot;
  let dynamicCd = false;
  let headMutated = false;
  let branchSwitched = false;
  const dirStack = [];

  for (const item of items) {
    if (item.type === 'push_scope') {
      dirStack.push({ dir: currentDir, dynamicCd });
      continue;
    }
    if (item.type === 'pop_scope') {
      if (dirStack.length > 0) {
        const prev = dirStack.pop();
        currentDir = prev.dir;
        dynamicCd = prev.dynamicCd;
      }
      continue;
    }

    const { tokens, envVars, chdir } = unwrapCommandTokens(item.tokens);
    if (tokens.length === 0) continue;
    const bin = tokens[0].split(/[/\\]/).at(-1).toLowerCase().replace(/\.exe$/, '');
    let cmdDir = currentDir;
    let cmdDynamicDir = dynamicCd;
    if (chdir) {
      if (hasShellExpansion(chdir)) {
        cmdDynamicDir = true;
      } else {
        const nextDir = resolve(currentDir, chdir);
        if (existsSync(nextDir)) {
          cmdDir = nextDir;
          cmdDynamicDir = false;
        }
      }
    }

    if (bin === 'docker' && isDestructiveDocker(tokens)) {
      return {
        allowed: false,
        reason: 'Blocked by hook: global Docker cleanup is forbidden; use isolated run-owned resources.',
      };
    }

    if (bin === 'cd' || bin === 'pushd' || bin === 'set-location') {
      const dirArg = tokens.slice(1).find((t) => {
        const lower = t.toLowerCase();
        return lower !== '/d' && lower !== '-path' && lower !== '-literalpath' && !t.startsWith('-');
      });
      if (dirArg) {
        if (hasShellExpansion(dirArg)) {
          dynamicCd = true;
        } else {
          const nextDir = resolve(currentDir, dirArg);
          if (existsSync(nextDir)) {
            currentDir = nextDir;
            dynamicCd = false;
          }
        }
      }
      continue;
    }

    let isCommit = false;
    let isPush = false;
    let isPushOrPr = false;
    let gitCtx = { cwdDir: cmdDir, gitDir: null, workTree: null, subArgs: [], dynamicTarget: false };

    if (bin === 'git') {
      const parsed = parseGitInvocation(tokens, cmdDir, envVars);
      gitCtx = parsed;
      isCommit = parsed.subcommand === 'commit';
      isPush = parsed.subcommand === 'push';
      isPushOrPr = isPush;
      if (parsed.subcommand === 'switch' || (parsed.subcommand === 'checkout' && isBranchSwitchingCheckout(parsed.subArgs))) {
        branchSwitched = true;
        headMutated = true;
      } else if (HEAD_MUTATING_GIT_SUBCOMMANDS.has(parsed.subcommand)) {
        headMutated = true;
      }
    } else if (bin === 'gh') {
      const sub1 = String(tokens[1] ?? '').toLowerCase();
      const sub2 = String(tokens[2] ?? '').toLowerCase();
      if (sub1 === 'pr' && sub2 === 'create') {
        isPushOrPr = true;
      } else if (sub1 === 'api' && isMutatingGhApiPulls(tokens)) {
        isPushOrPr = true;
      }
    }

    if (!isCommit && !isPushOrPr) continue;

    // Fail closed if dynamic shell variables hide the target git repository on commit/push.
    if (gitCtx.dynamicTarget || cmdDynamicDir) {
      return {
        allowed: false,
        reason:
          'Blocked by hook: cannot safely verify a git commit/push whose repository path uses shell variable expansion. Use a literal directory path.',
      };
    }

    // Block chaining `git checkout`/`git switch` with commit/push/PR creation so hooks always inspect the real target branch.
    if (branchSwitched) {
      return {
        allowed: false,
        reason:
          'Blocked by hook: cannot chain git checkout/switch with commit, push, or PR creation in one shell call. Switch branches first so branch protection can verify the target branch.',
      };
    }

    // Block chaining HEAD-mutating git commands with push/PR creation in one shell call (prevents bypassing fresh-HEAD verification).
    if (isPushOrPr && headMutated) {
      return {
        allowed: false,
        reason:
          'Blocked by hook: cannot chain a HEAD-mutating git command (commit/rebase/merge/reset) with push or PR creation in one shell call. Finish the git mutation, run `pnpm verify:pr` on the new HEAD, then push.',
      };
    }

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

    if (isPush) {
      const { pushesMain, hasDynamicRefspec } = inspectPushRefspecs(gitCtx.subArgs);
      if (pushesMain) {
        return {
          allowed: false,
          reason: 'Blocked by hook: pushing directly to main/master is forbidden.',
        };
      }
      if (hasDynamicRefspec) {
        return {
          allowed: false,
          reason:
            'Blocked by hook: cannot safely verify git push with shell variable expansion in remote/refspec. Use a literal branch name.',
        };
      }
    }

    if (!isPushOrPr) continue;

    // Must have clean working tree before pushing/creating PR (fail closed on git status errors).
    let dirty = '';
    try {
      dirty = runGitTarget(gitCtx.cwdDir, gitCtx.gitDir, gitCtx.workTree, ['status', '--porcelain'], true);
    } catch {
      return {
        allowed: false,
        reason:
          'Blocked by hook: unable to verify clean working tree before push/PR creation. Ensure the target work tree is valid and clean.',
      };
    }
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
  try {
    const result = evaluateBashCommand(command, repoRoot);
    if (!result.allowed) {
      console.error(result.reason);
      process.exit(2);
    }
    process.exit(0);
  } catch (err) {
    console.error(`Blocked by hook: unexpected error evaluating Bash command (${err.message}).`);
    process.exit(2);
  }
}
