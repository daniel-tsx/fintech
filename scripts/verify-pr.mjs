#!/usr/bin/env node
// Local deterministic PR verification runner.
// Runs scoped checks, verifies git hygiene & review freshness, emits verification-report.json,
// auto-renders evidence.md, and fills pr.md from .github/pull_request_template.md.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  adversarialAttackApplies,
  analyzeDiffSignals,
  classifyFiles,
  extractAcceptanceCriteria,
  findOpenBlockingTodos,
  loadConfig,
  maxTier,
  normalizeLf,
  parseAdversarialReport,
  parseReviewReport,
  resolveCommonRepoRoot,
  runGit,
  sha256Text,
  shaMatches,
  tierApplies,
} from './lib/pr-verify-shared.mjs';
import { runAdversarialAttack } from './run-adversarial-attack.mjs';

export function parseArgs(argv) {
  const opts = {
    slug: null,
    base: null,
    tier: null,
    repo: process.cwd(),
    config: null,
    allowDirty: false,
    skipExec: false,
    skipRebaseCheck: false,
    forceAttack: false,
    noAttack: false,
    targetUrl: null,
    attackRunnerCommand: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--slug') opts.slug = argv[++i];
    else if (arg === '--base') opts.base = argv[++i];
    else if (arg === '--tier') {
      const value = argv[++i]?.toUpperCase();
      if (!['T0', 'T1', 'T2'].includes(value)) {
        throw new Error(`Invalid --tier "${value ?? ''}" (expected T0, T1, or T2)`);
      }
      opts.tier = value;
    }
    else if (arg === '--repo') opts.repo = resolve(argv[++i]);
    else if (arg === '--config') opts.config = argv[++i];
    else if (arg === '--allow-dirty') opts.allowDirty = true;
    else if (arg === '--skip-exec') opts.skipExec = true;
    else if (arg === '--skip-rebase-check') opts.skipRebaseCheck = true;
    else if (arg === '--attack') opts.forceAttack = true;
    else if (arg === '--no-attack') opts.noAttack = true;
    else if (arg === '--target') opts.targetUrl = argv[++i];
    else if (arg === '--attack-runner-cmd') opts.attackRunnerCommand = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/verify-pr.mjs --slug <task-slug> [--base origin/main] [--tier T0|T1|T2] [--target http://localhost:3000] [--attack|--no-attack] [--repo <dir>] [--config <path>]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function summarizeOutput(stdout, stderr) {
  const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
  if (!combined) return 'completed with no output';
  const lines = normalizeLf(combined)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const meaningful =
    lines.findLast((l) => /\b(pass|passed|fail|failed|tests?|errors?|checked|verified)\b/i.test(l)) ??
    lines.at(-1);
  return meaningful.slice(0, 140);
}

function findLatestNumberedFile(taskDir, prefix) {
  if (!existsSync(taskDir)) return null;
  const re = new RegExp(`^${prefix}-(\\d+)\\.md$`, 'i');
  const matches = readdirSync(taskDir)
    .filter((f) => re.test(f))
    .sort((a, b) => Number(b.match(re)[1]) - Number(a.match(re)[1]));
  return matches[0] ? join(taskDir, matches[0]) : null;
}

function selectChecks(config, scopes, tier, isGuardChange) {
  const scopeSet = new Set(scopes);
  return config.checks.filter((check) => {
    const scopeHit = (check.scopes ?? ['all']).some((s) => s === 'all' || scopeSet.has(s));
    if (!scopeHit) return false;
    return tierApplies(check.requiredOn ?? ['T0', 'T1', 'T2', 'GUARD'], tier, isGuardChange);
  });
}

function runCheckCommand(repoRoot, check, skipExec, baseRef) {
  const command = String(check.command).replaceAll('{{BASE_REF}}', baseRef);
  if (skipExec) {
    return {
      id: check.id,
      label: check.label,
      command,
      required: true,
      status: 'NOT_RUN',
      exitCode: null,
      durationMs: 0,
      summary: 'Skipped via --skip-exec',
    };
  }
  const started = Date.now();
  const res = spawnSync(command, {
    cwd: repoRoot,
    shell: true,
    encoding: 'utf8',
    timeout: check.timeoutMs ?? 600_000,
    maxBuffer: 64 << 20,
  });
  const durationMs = Date.now() - started;
  const passed = res.status === 0 && !res.error;
  return {
    id: check.id,
    label: check.label,
    command,
    required: true,
    status: passed ? 'PASS' : 'FAIL',
    exitCode: res.status ?? 1,
    durationMs,
    summary: res.error ? res.error.message : summarizeOutput(res.stdout, res.stderr),
  };
}

export function renderEvidenceMarkdown(report) {
  const lines = [
    `# Verification Evidence`,
    '',
    `- **Verdict:** \`${report.verdict}\` @ \`${report.headSha.slice(0, 12)}\` (\`${report.headSha}\`)`,
    `- **Branch:** \`${report.branch}\` (base: \`${report.baseRef}\` @ \`${report.baseSha.slice(0, 12)}\`)`,
    `- **Risk Tier:** \`${report.effectiveTier}\`${report.isGuardChange ? ' + `GUARD`' : ''} (profile: \`${report.profile}\`)`,
    `- **Generated At:** ${report.generatedAt}`,
    '',
    '## Machine Checks',
    '',
    '| Check | Command | Status | Duration | Summary |',
    '| :--- | :--- | :---: | ---: | :--- |',
  ];

  for (const c of report.checks) {
    const secs = `${(c.durationMs / 1000).toFixed(1)}s`;
    lines.push(
      `| ${c.label} | \`${c.command}\` | **${c.status}** | ${secs} | ${c.summary.replaceAll('|', '\\|')} |`
    );
  }

  lines.push('', '## Acceptance Criteria');
  if (report.acceptanceCriteria.length === 0) {
    lines.push('- No numbered ACs (`AC1`, `AC2`, ...) declared in `epic.md`.');
  } else {
    for (const ac of report.acceptanceCriteria) {
      lines.push(`- **${ac}:** Verified on \`${report.headSha.slice(0, 7)}\` (see machine checks & review)`);
    }
  }

  lines.push('', '## Independent Review');
  if (report.independentReview.required) {
    const r = report.independentReview;
    lines.push(
      `- **Required:** Yes (${report.effectiveTier}${report.isGuardChange ? ' / GUARD' : ''})`,
      `- **Status:** **${r.status}**`,
      `- **Reviewer:** ${r.reviewer ?? 'missing'}`,
      `- **Reviewed SHA:** ${r.reviewedSha ? `\`${r.reviewedSha}\`` : 'missing'}`,
      `- **Findings:** P0=${r.p0Count ?? 'n/a'}, P1=${r.p1Count ?? 'n/a'}, P2=${r.p2Count ?? 'n/a'}`
    );
  } else {
    lines.push('- Not required for this risk tier (self-review applies).');
  }

  lines.push('', '## Adversarial Break-Test (Fresh Context)');
  if (report.adversarialAttack.required || report.adversarialAttack.status !== 'NOT_REQUIRED') {
    const a = report.adversarialAttack;
    lines.push(
      `- **Required:** ${a.required ? 'Yes' : 'Optional'}`,
      `- **Status:** **${a.status}**`,
      `- **Target:** ${a.target ?? 'n/a'}`,
      `- **Reviewed SHA:** ${a.reviewedSha ? `\`${a.reviewedSha}\`` : 'missing'}`,
      `- **Attacks Executed:** ${a.attacksRun ?? 0}`,
      `- **Breaks Found:** ${a.breaksFound ?? 0} (P0=${a.p0Count ?? 0}, P1=${a.p1Count ?? 0}, P2=${a.p2Count ?? 0})`
    );
    if (a.summary) lines.push(`- **Summary:** ${a.summary}`);
  } else {
    lines.push('- Not required for this scope/tier.');
  }

  lines.push('', '## Review Signals');
  lines.push(
    `- **T2 files (${report.classification.t2Files.length}):** ${
      report.classification.t2Files.length
        ? report.classification.t2Files.map((f) => `\`${f}\``).join(', ')
        : 'none'
    }`,
    `- **Guard files (${report.classification.guardFiles.length}):** ${
      report.classification.guardFiles.length
        ? report.classification.guardFiles.map((f) => `\`${f}\``).join(', ')
        : 'none'
    }`,
    `- **Removed tests:** ${report.signals.removedTests.length}`,
    `- **Assertion warnings:** ${report.signals.assertionSignals.length}`,
    `- **Code hygiene warnings:** ${report.signals.codeHygiene.length}`,
    `- **Docs to check:** ${
      report.classification.docsToCheck.length
        ? report.classification.docsToCheck.map((d) => d.docs.join(' or ')).join('; ')
        : 'none'
    }`
  );

  if (report.blockers.length > 0) {
    lines.push('', '## Blocking Issues');
    for (const b of report.blockers) {
      lines.push(`- [ ] [BLOCKER] ${b}`);
    }
  }

  return lines.join('\n') + '\n';
}

function assemblePrMarkdown(repoRoot, report, taskFiles) {
  const templatePath = join(repoRoot, '.github', 'pull_request_template.md');
  const template = existsSync(templatePath)
    ? readFileSync(templatePath, 'utf8')
    : [
        '<!-- pr-evidence-meta: {{META_JSON}} -->',
        '## What and why\n\n{{WHAT_AND_WHY}}',
        '## Review guide\n\n{{REVIEW_GUIDE}}',
        '## Final verification\n\n{{FINAL_VERIFICATION}}',
        '## Reports\n\n{{EVIDENCE_MD}}',
      ].join('\n\n');

  const meta = {
    schema: 1,
    slug: report.slug,
    profile: report.profile,
    verdict: report.verdict,
    headSha: report.headSha,
    baseSha: report.baseSha,
    tier: report.effectiveTier,
    isGuardChange: report.isGuardChange,
    epicSha256: report.epicSha256,
    independentReview: report.independentReview,
    adversarialAttack: report.adversarialAttack,
    checksPassed: report.checks.filter((c) => c.status === 'PASS').length,
    checksTotal: report.checks.length,
    generatedAt: report.generatedAt,
  };

  const whatAndWhy =
    taskFiles.epic
      ?.split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .slice(0, 4)
      .join('\n') || 'Describe the problem and change.';

  const reviewGuideLines = [
    `- **Read carefully:** ${
      report.classification.t2Files.length
        ? report.classification.t2Files.map((f) => `\`${f}\``).join(', ')
        : report.changedFiles.slice(0, 5).map((f) => `\`${f}\``).join(', ') || 'none'
    }`,
    `- **Tests removed, weakened or skipped:** ${
      report.signals.removedTests.length || report.signals.skipsAdded.length
        ? `${report.signals.removedTests.length} removed, ${report.signals.skipsAdded.length} skipped`
        : 'none'
    }`,
  ];
  if (report.classification.docsToCheck.length > 0) {
    reviewGuideLines.push(
      `- **Docs to check:** ${report.classification.docsToCheck
        .map((d) => d.docs.join(' or '))
        .join(', ')} (update or state \`Docs: no change — <reason>\`)`
    );
  }

  const finalVerification = [
    `${report.verdict} @ \`${report.headSha}\`, task size \`${report.effectiveTier}\`${
      report.isGuardChange ? ' + `GUARD`' : ''
    }.`,
    `- **Checks:** ${report.checks.map((c) => `${c.id}=${c.status}`).join(', ') || 'none'}`,
    `- **Acceptance criteria:** ${report.acceptanceCriteria.length} declared in \`epic.md\``,
    `- **Diff accounted for:** ${report.changedFiles.length} file(s) changed`,
    `- **Blocking TODOs:** ${report.openBlockingTodos.length === 0 ? 'none' : report.openBlockingTodos.length}`,
    `- **Independent review:** ${
      report.independentReview.required ? report.independentReview.status : 'not required'
    }`,
    `- **Adversarial break-test:** ${
      report.adversarialAttack.required || report.adversarialAttack.status !== 'NOT_REQUIRED'
        ? `${report.adversarialAttack.status} (attacks=${report.adversarialAttack.attacksRun ?? 0}, breaks=${report.adversarialAttack.breaksFound ?? 0})`
        : 'not required'
    }`,
    `- **Hosted CI:** NOT RUN until PR is created/updated.`,
  ].join('\n');

  const replacements = {
    META_JSON: JSON.stringify(meta).replaceAll('-->', '--\\u003e'),
    WHAT_AND_WHY: whatAndWhy,
    REVIEW_GUIDE: reviewGuideLines.join('\n'),
    FINAL_VERIFICATION: finalVerification,
    EPIC_MD: taskFiles.epic?.trim() || '_No epic.md provided._',
    OUTPUT_MD: taskFiles.output?.trim() || '_No output.md provided._',
    TODO_MD: taskFiles.todo?.trim() || '_No todo.md provided._',
    EVIDENCE_MD: report.evidenceMarkdown.trim(),
  };

  return template.replace(
    /\{\{(META_JSON|WHAT_AND_WHY|REVIEW_GUIDE|FINAL_VERIFICATION|EPIC_MD|OUTPUT_MD|TODO_MD|EVIDENCE_MD)\}\}/g,
    (_, key) => replacements[key]
  );
}

export async function verifyPr(opts) {
  const repoRoot = opts.repo;
  const config = loadConfig(repoRoot, opts.config);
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

  const blockers = [];

  if (branch === config.baseBranch || branch === 'main' || branch === 'master') {
    blockers.push(`Refusing to verify on protected branch "${branch}"; use a dedicated task branch.`);
  }

  const statusPorcelain = runGit(repoRoot, ['status', '--porcelain']);
  if (!opts.allowDirty && statusPorcelain.length > 0) {
    blockers.push('Working tree is not clean. Commit or stash all changes before verification.');
  }

  if (!opts.skipRebaseCheck) {
    const ancestorCheck = spawnSync('git', ['merge-base', '--is-ancestor', baseSha, headSha], {
      cwd: repoRoot,
      stdio: 'ignore',
    });
    if (ancestorCheck.status !== 0) {
      blockers.push(`Branch is not rebased onto ${baseRef} (${baseSha.slice(0, 7)}). Rebase first.`);
    }
  }

  const changedFiles = runGit(repoRoot, ['diff', '--name-only', `${baseSha}...${headSha}`])
    .split('\n')
    .map((f) => f.trim())
    .filter(Boolean);

  const diffText = runGit(repoRoot, ['diff', '--unified=0', '--no-color', `${baseSha}...${headSha}`]);
  const classification = classifyFiles(changedFiles, config);
  const effectiveTier = maxTier(opts.tier ?? 'T0', classification.tier);
  const isGuardChange = classification.isGuardChange;
  const signals = analyzeDiffSignals(diffText, config);

  for (const err of signals.errors) {
    blockers.push(`Review signal blocker: ${err}`);
  }

  // Run scoped checks (substitute validated 40-hex baseSha to avoid shell metacharacters).
  const selectedChecks = selectChecks(config, classification.scopes, effectiveTier, isGuardChange);
  const checkResults = selectedChecks.map((check) =>
    runCheckCommand(repoRoot, check, opts.skipExec, baseSha)
  );
  for (const res of checkResults) {
    if (res.status !== 'PASS') {
      blockers.push(`Required check "${res.id}" is ${res.status}: ${res.summary}`);
    }
  }

  // Inspect task artifacts under <common-repo-root>/.tmp/<slug>/ (works identically from worktrees).
  const commonRoot = resolveCommonRepoRoot(repoRoot);
  const taskDir = join(commonRoot, '.tmp', slug);
  mkdirSync(taskDir, { recursive: true });
  const readTaskFile = (name) => {
    const p = join(taskDir, name);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  };
  const taskFiles = {
    epic: readTaskFile('epic.md'),
    output: readTaskFile('output.md'),
    todo: readTaskFile('todo.md'),
  };

  const requireEvidence = tierApplies(
    config.contract.requireEvidenceSectionOn,
    effectiveTier,
    isGuardChange
  );
  let epicSha256 = null;
  let acceptanceCriteria = [];

  if (taskFiles.epic) {
    epicSha256 = sha256Text(taskFiles.epic);
    acceptanceCriteria = extractAcceptanceCriteria(taskFiles.epic);
  } else if (requireEvidence) {
    blockers.push(`Missing .tmp/${slug}/epic.md (required for ${effectiveTier}).`);
  }

  if (requireEvidence && !taskFiles.output) {
    blockers.push(`Missing .tmp/${slug}/output.md (required for ${effectiveTier}).`);
  } else if (taskFiles.output && changedFiles.length > 0) {
    const unaccounted = changedFiles.filter((f) => !taskFiles.output.includes(f));
    if (unaccounted.length > 0) {
      blockers.push(
        `Unaccounted files in git diff not listed in output.md: ${unaccounted.slice(0, 5).join(', ')}`
      );
    }
  }

  const openBlockingTodos = taskFiles.todo ? findOpenBlockingTodos(taskFiles.todo) : [];
  if (openBlockingTodos.length > 0) {
    blockers.push(`Open blocking TODO(s) in todo.md: ${openBlockingTodos.join('; ')}`);
  }

  // Verify independent review on HEAD when required.
  const reviewRequired = tierApplies(
    config.contract.requireIndependentReviewOn,
    effectiveTier,
    isGuardChange
  );
  const requireEpicMatch = tierApplies(
    config.contract.requireEpicHashMatchOn,
    effectiveTier,
    isGuardChange
  );
  const independentReview = {
    required: reviewRequired,
    status: reviewRequired ? 'MISSING' : 'NOT_REQUIRED',
    file: null,
    reviewer: null,
    reviewedSha: null,
    briefSha: null,
    p0Count: null,
    p1Count: null,
    p2Count: null,
    blocking: false,
  };

  if (reviewRequired) {
    const latestReviewPath = findLatestNumberedFile(taskDir, 'review');
    if (!latestReviewPath) {
      blockers.push(
        `Independent review required for ${effectiveTier}${isGuardChange ? '/GUARD' : ''}, but no .tmp/${slug}/review-*.md found.`
      );
    } else {
      const parsed = parseReviewReport(readFileSync(latestReviewPath, 'utf8'));
      const relReviewPath = relative(commonRoot, latestReviewPath).replaceAll('\\', '/');
      Object.assign(independentReview, parsed, { file: relReviewPath });

      if (!shaMatches(parsed.reviewedSha, headSha)) {
        independentReview.status = 'STALE_SHA';
        blockers.push(
          `Independent review SHA (${parsed.reviewedSha ?? 'none'}) does not match current HEAD (${headSha.slice(0, 12)}). Re-run review.`
        );
      } else if (requireEpicMatch && epicSha256 && parsed.briefSha !== epicSha256) {
        independentReview.status = 'EPIC_CHANGED';
        blockers.push(
          `epic.md hash (${epicSha256.slice(0, 12)}) changed after independent review (${parsed.briefSha?.slice(0, 12) ?? 'missing'}). Re-review and re-approve.`
        );
      } else if (parsed.emptyBody) {
        independentReview.status = 'EMPTY_OR_FAILED';
        blockers.push(
          'Independent review report has no body (review CLI likely failed). Re-run independent review.'
        );
      } else if (parsed.blocking || parsed.p0Count > 0 || parsed.p1Count > 0) {
        independentReview.status = 'BLOCKED_FINDINGS';
        const reason =
          parsed.p0Count > 0 || parsed.p1Count > 0
            ? `P0=${parsed.p0Count}, P1=${parsed.p1Count}`
            : parsed.hasExplicitCleanSignal === false
              ? 'missing explicit non-blocking verdict'
              : 'explicitly marked blocking';
        blockers.push(`Independent review blocked merge (${reason}).`);
      } else {
        independentReview.status = 'PASS';
      }
    }
  }

  // Fresh-context Adversarial Break-Test gate.
  const attackRequired = adversarialAttackApplies(config, classification, effectiveTier);
  const adversarialAttack = {
    required: attackRequired,
    status: attackRequired ? 'MISSING' : 'NOT_REQUIRED',
    file: null,
    agent: 'adversarial-breaker',
    target: null,
    reviewedSha: null,
    briefSha: null,
    attacksRun: 0,
    breaksFound: 0,
    p0Count: 0,
    p1Count: 0,
    p2Count: 0,
    blocking: false,
    summary: null,
  };

  if (attackRequired || opts.forceAttack) {
    let latestAttackPath = findLatestNumberedFile(taskDir, 'attack');
    let parsedAttack = latestAttackPath
      ? parseAdversarialReport(readFileSync(latestAttackPath, 'utf8'))
      : null;

    const needsFreshSpawn =
      opts.forceAttack ||
      !parsedAttack ||
      parsedAttack.status === 'NOT_RUN' ||
      !shaMatches(parsedAttack.reviewedSha, headSha) ||
      (requireEpicMatch && epicSha256 && parsedAttack.briefSha !== epicSha256);

    if (needsFreshSpawn && !opts.noAttack && (config.adversarialAttack.autoSpawn || opts.forceAttack)) {
      const spawned = await runAdversarialAttack({
        repo: repoRoot,
        config: opts.config,
        slug,
        base: baseRef,
        target: opts.targetUrl,
        runnerCommand: opts.attackRunnerCommand,
      });
      latestAttackPath = spawned.reportPath;
      parsedAttack = spawned.verdict;
    }

    if (!latestAttackPath || !parsedAttack) {
      blockers.push(
        `Adversarial break-test required for ${effectiveTier}, but no .tmp/${slug}/attack-*.md found. Run \`pnpm verify:attack --slug ${slug}\`.`
      );
    } else {
      const relAttackPath = relative(commonRoot, latestAttackPath).replaceAll('\\', '/');
      Object.assign(adversarialAttack, parsedAttack, { file: relAttackPath });

      if (!shaMatches(parsedAttack.reviewedSha, headSha)) {
        adversarialAttack.status = 'STALE_SHA';
        blockers.push(
          `Adversarial attack SHA (${parsedAttack.reviewedSha ?? 'none'}) does not match current HEAD (${headSha.slice(0, 12)}). Re-run \`pnpm verify:attack --slug ${slug}\`.`
        );
      } else if (requireEpicMatch && epicSha256 && parsedAttack.briefSha !== epicSha256) {
        adversarialAttack.status = 'EPIC_CHANGED';
        blockers.push(
          `epic.md hash changed after adversarial break-test. Re-run \`pnpm verify:attack --slug ${slug}\`.`
        );
      } else if (parsedAttack.status === 'BROKEN' || parsedAttack.p0Count > 0 || parsedAttack.p1Count > 0) {
        adversarialAttack.status = 'BROKEN';
        blockers.push(
          `Adversarial breaker BROKE the feature on ${headSha.slice(0, 12)} (breaks=${parsedAttack.breaksFound}, P0=${parsedAttack.p0Count}, P1=${parsedAttack.p1Count}). Fix & add regression tests.`
        );
      } else if (parsedAttack.status !== 'HELD' || parsedAttack.blocking || parsedAttack.attacksRun <= 0) {
        adversarialAttack.status = 'NOT_RUN';
        blockers.push(
          `Adversarial break-test did not complete cleanly (${parsedAttack.summary ?? 'status=' + parsedAttack.status}).`
        );
      } else {
        adversarialAttack.status = 'HELD';
      }
    }
  }

  const verdict = blockers.length === 0 ? 'READY' : 'NOT_READY';
  const report = {
    schema: 1,
    slug,
    profile: config.profile,
    verdict,
    branch,
    baseRef,
    baseSha,
    headSha,
    declaredTier: opts.tier,
    detectedTier: classification.tier,
    effectiveTier,
    isGuardChange,
    changedFiles,
    classification,
    signals,
    checks: checkResults,
    epicSha256,
    acceptanceCriteria,
    openBlockingTodos,
    independentReview,
    adversarialAttack,
    blockers,
    generatedAt: new Date().toISOString(),
  };

  report.evidenceMarkdown = renderEvidenceMarkdown(report);
  const prMarkdown = assemblePrMarkdown(repoRoot, report, taskFiles);

  writeFileSync(join(taskDir, 'verification-report.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(taskDir, 'evidence.md'), report.evidenceMarkdown);
  writeFileSync(join(taskDir, 'pr.md'), prMarkdown);

  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const report = await verifyPr(opts);
    console.log(
      `PR Verification: ${report.verdict} @ ${report.headSha.slice(0, 12)} (tier=${report.effectiveTier}${
        report.isGuardChange ? '+GUARD' : ''
      }, checks=${report.checks.filter((c) => c.status === 'PASS').length}/${report.checks.length})`
    );
    if (report.blockers.length > 0) {
      console.error('Blockers:');
      for (const b of report.blockers) console.error(`  - ${b}`);
      process.exit(1);
    }
    console.log(`Artifacts written to .tmp/${report.slug}/ (verification-report.json, evidence.md, pr.md)`);
    process.exit(0);
  } catch (err) {
    console.error(`verify-pr error: ${err.message}`);
    process.exit(2);
  }
}
