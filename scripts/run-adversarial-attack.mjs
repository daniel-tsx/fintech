#!/usr/bin/env node
// Fresh-Context Adversarial Feature Breaker Spawner.
// Builds an unbiased attack brief for the feature on the current branch, optionally starts
// the local target app, spawns a fresh read-only breaker subagent, and writes an immutable
// `.tmp/<slug>/attack-<n>.md` report containing a validated `<!-- adversarial-verdict: ... -->`.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  parseAdversarialReport,
  resolveCommonRepoRoot,
  runGit,
  sha256Text,
} from './lib/pr-verify-shared.mjs';

export function parseArgs(argv) {
  const opts = {
    slug: null,
    base: null,
    target: null,
    repo: process.cwd(),
    config: null,
    runnerCommand: null,
    model: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slug') opts.slug = argv[++i];
    else if (a === '--base') opts.base = argv[++i];
    else if (a === '--target') opts.target = argv[++i];
    else if (a === '--repo') opts.repo = resolve(argv[++i]);
    else if (a === '--config') opts.config = argv[++i];
    else if (a === '--runner-cmd') opts.runnerCommand = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node scripts/run-adversarial-attack.mjs --slug <task-slug> [--base origin/main] [--target http://localhost:3000] [--repo <dir>] [--config <path>] [--runner-cmd <cmd>]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

function nextAttackReportPath(taskDir) {
  let maxN = 0;
  if (existsSync(taskDir)) {
    for (const file of readdirSync(taskDir)) {
      const m = file.match(/^attack-(\d+)\.md$/i);
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
  }
  return join(taskDir, `attack-${maxN + 1}.md`);
}

async function isUrlReachable(url, timeoutMs = 2000) {
  if (!url) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res.status > 0;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForUrl(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isUrlReachable(url, 1500)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function buildAttackPrompt({
  repoRoot,
  headSha,
  baseRef,
  epicPath,
  epicSha256,
  changedFiles,
  diffExcerpt,
  targetUrl,
  briefFilePath,
}) {
  return [
    'You are running as a FRESH-CONTEXT adversarial breaker subagent.',
    'Mission: Actively attack the feature changed on this branch and try to make it fail, crash, corrupt state, leak data, or violate its acceptance criteria.',
    '',
    `Repository: ${repoRoot}`,
    `Base ref: ${baseRef}`,
    `Target HEAD SHA: ${headSha}`,
    `Epic brief: ${epicPath ?? 'none provided'} (SHA-256: ${epicSha256 ?? 'null'})`,
    `Target local app URL: ${targetUrl}`,
    `Attack brief file: ${briefFilePath}`,
    '',
    'Changed files on this branch:',
    ...(changedFiles.length ? changedFiles.map((f) => `- ${f}`) : ['- (none)']),
    '',
    'Rules:',
    '- Read-only on repository files. Put any temporary scripts in a fresh OS temp directory and clean them up.',
    '- Local/mocked targets only. Never touch production endpoints, live providers, or .env secrets.',
    '- Focus attacks specifically on the feature touched by this branch.',
    '- Report every reproduced break (P0/P1/P2) with exact repro steps, expected vs actual behavior, plus every attack vector that held.',
    `- On the VERY LAST LINE (standalone unfenced line — do NOT wrap in backticks or a code fence), emit exact JSON:`,
    `<!-- adversarial-verdict: {"sha":"${headSha}","briefSha":${
      epicSha256 ? `"${epicSha256}"` : 'null'
    },"agent":"adversarial-breaker","status":"HELD|BROKEN|NOT_RUN","target":"${targetUrl}","attacksRun":0,"breaksFound":0,"p0":0,"p1":0,"p2":0,"blocking":false} -->`,
    '',
    'Diff excerpt:',
    '```diff',
    diffExcerpt,
    '```',
  ].join('\n');
}

export async function runAdversarialAttack(opts) {
  const repoRoot = opts.repo;
  const config = loadConfig(repoRoot, opts.config);
  const cfg = config.adversarialAttack;
  const baseRef = opts.base ?? `origin/${config.baseBranch}`;
  const branch = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headSha = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const baseSha = runGit(repoRoot, ['rev-parse', baseRef]);
  const slug =
    opts.slug ??
    branch
      .replace(/^(feat|fix|chore|docs|refactor|test)\//, '')
      .replace(/[^a-z0-9._-]+/gi, '-')
      .toLowerCase();

  const commonRoot = resolveCommonRepoRoot(repoRoot);
  const taskDir = join(commonRoot, '.tmp', slug);
  mkdirSync(taskDir, { recursive: true });

  const epicPath = join(taskDir, 'epic.md');
  const epicContent = existsSync(epicPath) ? readFileSync(epicPath, 'utf8') : null;
  const epicSha256 = epicContent ? sha256Text(epicContent) : null;

  const changedFiles = runGit(repoRoot, ['diff', '--name-only', `${baseSha}...${headSha}`])
    .split('\n')
    .map((f) => f.trim())
    .filter(Boolean);

  const fullDiff = runGit(repoRoot, ['diff', '--no-color', `${baseSha}...${headSha}`]);
  const maxDiffChars = 48_000;
  const diffExcerpt =
    fullDiff.length > maxDiffChars
      ? `${fullDiff.slice(0, maxDiffChars)}\n... [diff truncated at ${maxDiffChars} chars; inspect full diff with git diff ${baseSha}...${headSha}]`
      : fullDiff;

  const targetUrl =
    opts.target ?? process.env[cfg.targetUrlEnv] ?? cfg.defaultTargetUrl ?? 'http://localhost:3000';
  const briefFilePath = join(taskDir, 'attack-brief.md');
  const prompt = buildAttackPrompt({
    repoRoot,
    headSha,
    baseRef,
    epicPath: epicContent ? epicPath : null,
    epicSha256,
    changedFiles,
    diffExcerpt,
    targetUrl,
    briefFilePath,
  });
  writeFileSync(briefFilePath, prompt + '\n');

  // Optionally boot the target app if startCommand is configured and target is not already up.
  let startedServer = null;
  const readyCheckUrl = cfg.readyUrl ?? targetUrl;
  try {
    if (cfg.startCommand && !(await isUrlReachable(readyCheckUrl))) {
      startedServer = spawn(cfg.startCommand, {
        cwd: repoRoot,
        shell: true,
        stdio: 'ignore',
        detached: false,
      });
      const ready = await waitForUrl(readyCheckUrl, cfg.startupTimeoutMs);
      if (!ready) {
        const reportPath = nextAttackReportPath(taskDir);
        const fallbackBody = [
          `Reviewed SHA: ${headSha}`,
          `Brief: ${epicSha256 ?? 'none'}`,
          `Agent: adversarial-breaker`,
          '',
          `Target app failed to become reachable at ${readyCheckUrl} within ${cfg.startupTimeoutMs}ms.`,
          `<!-- adversarial-verdict: ${JSON.stringify({
            sha: headSha,
            briefSha: epicSha256,
            agent: 'adversarial-breaker',
            status: 'NOT_RUN',
            target: targetUrl,
            attacksRun: 0,
            breaksFound: 0,
            p0: 0,
            p1: 0,
            p2: 0,
            blocking: true,
            summary: `Target app failed to start at ${readyCheckUrl}`,
          })} -->`,
        ].join('\n');
        writeFileSync(reportPath, fallbackBody + '\n');
        return { reportPath, verdict: parseAdversarialReport(fallbackBody) };
      }
    }

    const runnerCommand = opts.runnerCommand ?? cfg.runnerCommand;
    const model = opts.model ?? cfg.model;
    const env = {
      ...process.env,
      ATTACK_BRIEF_FILE: briefFilePath,
      ATTACK_HEAD_SHA: headSha,
      ATTACK_BASE_SHA: baseSha,
      ATTACK_EPIC_SHA: epicSha256 ?? '',
      ATTACK_TARGET_URL: targetUrl,
      ATTACK_REPO_ROOT: repoRoot,
    };

    let execResult;
    if (runnerCommand) {
      execResult = spawnSync(runnerCommand, {
        cwd: repoRoot,
        shell: true,
        encoding: 'utf8',
        env,
        timeout: cfg.timeoutMs,
        maxBuffer: 64 << 20,
      });
    } else {
      // Default: spawn Claude Code in a completely fresh print-mode session using adversarial-breaker agent.
      // Validate single-token runner/model and pass the full brief on stdin so Windows avoids DEP0190 arg splitting.
      const safeToken = /^[a-zA-Z0-9._:/\\-]+$/;
      const runner = cfg.runner || 'claude';
      if (!safeToken.test(runner)) {
        throw new Error(`Unsafe adversarialAttack.runner token: ${runner}`);
      }
      if (model && !safeToken.test(model)) {
        throw new Error(`Unsafe adversarialAttack.model token: ${model}`);
      }
      const args = [
        '-p',
        '--agent',
        'adversarial-breaker',
        '--disallowedTools',
        'Edit,Write,NotebookEdit',
      ];
      if (model) args.push('--model', model);

      const spawnOpts = {
        cwd: repoRoot,
        encoding: 'utf8',
        input: prompt,
        env,
        timeout: cfg.timeoutMs,
        maxBuffer: 64 << 20,
      };
      execResult =
        process.platform === 'win32'
          ? spawnSync([runner, ...args].join(' '), { ...spawnOpts, shell: true })
          : spawnSync(runner, args, spawnOpts);
    }

    const reportPath = nextAttackReportPath(taskDir);
    const rawStdout = (execResult.stdout ?? '').trim();
    const rawStderr = (execResult.stderr ?? '').trim();

    let body;
    if (execResult.error || (execResult.status !== 0 && !rawStdout.includes('adversarial-verdict:'))) {
      const errMsg = execResult.error
        ? execResult.error.message
        : `Runner exited with status ${execResult.status}: ${rawStderr.slice(0, 400)}`;
      body = [
        `Reviewed SHA: ${headSha}`,
        `Brief: ${epicSha256 ?? 'none'}`,
        `Agent: adversarial-breaker`,
        '',
        `## Adversarial Breaker Error`,
        '',
        errMsg,
        '',
        `<!-- adversarial-verdict: ${JSON.stringify({
          sha: headSha,
          briefSha: epicSha256,
          agent: 'adversarial-breaker',
          status: 'NOT_RUN',
          target: targetUrl,
          attacksRun: 0,
          breaksFound: 0,
          p0: 0,
          p1: 0,
          p2: 0,
          blocking: true,
          summary: errMsg.slice(0, 160),
        })} -->`,
      ].join('\n');
    } else {
      const header = [
        `Reviewed SHA: ${headSha}`,
        `Brief: ${epicSha256 ?? 'none'}`,
        `Agent: adversarial-breaker`,
        '',
      ].join('\n');
      body = rawStdout.startsWith('Reviewed SHA:') ? rawStdout : header + rawStdout;
    }

    writeFileSync(reportPath, body + '\n');
    const verdict = parseAdversarialReport(body);
    return { reportPath, verdict };
  } finally {
    if (startedServer && !startedServer.killed) {
      try {
        startedServer.kill();
      } catch {
        // Best effort cleanup.
      }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const { reportPath, verdict } = await runAdversarialAttack(opts);
    console.log(
      `Adversarial Attack: ${verdict.status} @ ${verdict.reviewedSha?.slice(0, 12) ?? 'unknown'} (attacks=${verdict.attacksRun}, breaks=${verdict.breaksFound}, P0=${verdict.p0Count}, P1=${verdict.p1Count}, P2=${verdict.p2Count})`
    );
    console.log(`Report written to ${reportPath}`);
    process.exit(verdict.status === 'HELD' && !verdict.blocking ? 0 : 1);
  } catch (err) {
    console.error(`run-adversarial-attack error: ${err.message}`);
    process.exit(2);
  }
}
