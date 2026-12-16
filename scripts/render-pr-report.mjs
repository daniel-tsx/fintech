#!/usr/bin/env node
// Aggregates CI job statuses + PR contract validation result into:
//  1) A clean, scannable sticky PR Verification Report Markdown (`<!-- pr-verification-report -->`)
//  2) A machine-readable merge-readiness.json verdict
// Exits 0 if READY TO MERGE, 1 if BLOCKED (driving the single GitHub Ruleset status check).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function parseArgs(argv) {
  const opts = {
    contractFile: null,
    jobsFile: null,
    outMd: 'pr-report.md',
    outJson: 'merge-readiness.json',
    runUrl: null,
    marker: '<!-- pr-verification-report -->',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--contract') opts.contractFile = argv[++i];
    else if (a === '--jobs') opts.jobsFile = argv[++i];
    else if (a === '--out-md') opts.outMd = argv[++i];
    else if (a === '--out-json') opts.outJson = argv[++i];
    else if (a === '--run-url') opts.runUrl = argv[++i];
    else if (a === '--marker') opts.marker = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function normalizeJobStatus(rawResult) {
  const r = String(rawResult ?? '').toLowerCase();
  if (r === 'success' || r === 'pass') return 'PASS';
  if (r === 'skipped') return 'SKIPPED';
  if (r === 'cancelled') return 'CANCELLED';
  return 'FAIL';
}

export function buildMergeReadiness({ contract, jobs, runUrl = null, marker = '<!-- pr-verification-report -->' }) {
  const evaluatedJobs = (jobs ?? []).map((j) => {
    const status = normalizeJobStatus(j.result);
    const required = Boolean(j.required);
    const ok = status === 'PASS' || (!required && status === 'SKIPPED');
    return {
      id: j.id,
      label: j.label,
      required,
      status,
      ok,
      detail: j.detail ?? '',
      url: j.url ?? runUrl,
    };
  });

  const blockers = [];
  for (const job of evaluatedJobs) {
    if (!job.ok) {
      blockers.push(`${job.required ? 'Required' : 'Optional'} CI check "${job.label}" is ${job.status}`);
    }
  }
  if (contract && !contract.passed) {
    for (const b of contract.blockers ?? []) blockers.push(b);
  }

  const mergeReady = blockers.length === 0;
  const headShort = contract?.headSha ? contract.headSha.slice(0, 12) : 'unknown';
  const tierBadge = contract
    ? `\`${contract.tier}\`${contract.isGuardChange ? ' + `GUARD`' : ''}`
    : '`unknown`';

  const lines = [
    marker,
    `## PR Verification Report — ${mergeReady ? 'READY TO MERGE' : 'BLOCKED'}`,
    '',
    '| Field | Value |',
    '| :--- | :--- |',
    `| **Verdict** | **${mergeReady ? 'READY TO MERGE' : 'BLOCKED'}** (${
      mergeReady ? 'all required gates passed' : `${blockers.length} blocker(s)`
    }) |`,
    `| **Commit SHA** | \`${headShort}\` (${contract?.shaFresh ? 'verified fresh — matches PR HEAD' : 'stale or unverified'}) |`,
    `| **Detected Risk Tier** | ${tierBadge} (profile: \`${contract?.profile ?? 'unknown'}\`) |`,
    `| **Independent Review** | ${
      contract?.review?.required
        ? `**${contract.review.status}** (${contract.review.source ?? 'none'}${
            contract.review.reviewedSha ? ` @ \`${contract.review.reviewedSha.slice(0, 7)}\`` : ''
          })`
        : 'Not required for this scope/tier'
    } |`,
    `| **Adversarial Break-Test** | ${
      contract?.adversarialAttack?.required
        ? `**${contract.adversarialAttack.status}** (${contract.adversarialAttack.attacksRun ?? 0} attacks, ${
            contract.adversarialAttack.breaksFound ?? 0
          } breaks${
            contract.adversarialAttack.reviewedSha
              ? ` @ \`${contract.adversarialAttack.reviewedSha.slice(0, 7)}\``
              : ''
          })`
        : 'Not required for this scope/tier'
    } |`,
    '',
    '### Machine Verification Evidence',
    '',
    '| Gate | Required | Status | Evidence / Details |',
    '| :--- | :---: | :---: | :--- |',
  ];

  for (const job of evaluatedJobs) {
    const reqText = job.required ? 'Yes' : 'Optional';
    const detail = job.detail || (job.url ? `[Workflow run](${job.url})` : '—');
    lines.push(`| ${job.label} | ${reqText} | **${job.status}** | ${detail.replaceAll('|', '\\|')} |`);
  }

  if (contract?.adversarialAttack?.required) {
    const a = contract.adversarialAttack;
    const statusLabel = a.status === 'HELD' ? 'PASS (HELD)' : `FAIL (${a.status})`;
    lines.push(
      `| Adversarial Break-Test (Fresh Context) | Yes | **${statusLabel}** | ${a.attacksRun} attacks executed, ${a.breaksFound} break(s) (P0=${a.p0Count}, P1=${a.p1Count}, P2=${a.p2Count}) |`
    );
  }

  if (contract) {
    lines.push(
      `| PR Evidence Contract | Yes | **${contract.passed ? 'PASS' : 'FAIL'}** | ${
        contract.passed
          ? `Required sections, SHA freshness & review rules verified`
          : `${contract.blockers.length} contract blocker(s)`
      } |`
    );
  }

  if (blockers.length > 0) {
    lines.push('', '### Blocking Issues (Must Resolve Before Merge)');
    for (const b of blockers) lines.push(`- ${b}`);
  }

  if (contract) {
    lines.push('', '### Reviewer Attention Signals');
    lines.push(
      `- **Changed files:** ${contract.changedFiles.length}`,
      `- **T2 files (${contract.classification.t2Files.length}):** ${
        contract.classification.t2Files.length
          ? contract.classification.t2Files.map((f) => `\`${f}\``).join(', ')
          : 'none'
      }`,
      `- **Guard files (${contract.classification.guardFiles.length}):** ${
        contract.classification.guardFiles.length
          ? contract.classification.guardFiles.map((f) => `\`${f}\``).join(', ')
          : 'none'
      }`
    );
    if (contract.warnings.length > 0) {
      lines.push('', '### Warnings (Non-Blocking)');
      for (const w of contract.warnings) lines.push(`- ${w}`);
    }
  }

  lines.push(
    '',
    '---',
    `*Auto-updated on commit \`${headShort}\` by PR Verification Gate${
      runUrl ? ` ([run](${runUrl}))` : ''
    }. Human squash-merge required.*`
  );

  return {
    mergeReady,
    verdict: mergeReady ? 'READY' : 'BLOCKED',
    headSha: contract?.headSha ?? null,
    tier: contract?.tier ?? null,
    isGuardChange: Boolean(contract?.isGuardChange),
    blockers,
    jobs: evaluatedJobs,
    markdown: lines.join('\n') + '\n',
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.contractFile) throw new Error('--contract <path> is required');
    const contract = JSON.parse(readFileSync(opts.contractFile, 'utf8'));
    const jobs = opts.jobsFile ? JSON.parse(readFileSync(opts.jobsFile, 'utf8')) : [];

    const rendered = buildMergeReadiness({
      contract,
      jobs,
      runUrl: opts.runUrl,
      marker: opts.marker,
    });

    writeFileSync(opts.outMd, rendered.markdown);
    writeFileSync(
      opts.outJson,
      JSON.stringify(
        {
          mergeReady: rendered.mergeReady,
          verdict: rendered.verdict,
          headSha: rendered.headSha,
          tier: rendered.tier,
          isGuardChange: rendered.isGuardChange,
          blockers: rendered.blockers,
          jobs: rendered.jobs,
        },
        null,
        2
      ) + '\n'
    );

    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, rendered.markdown);
    }

    console.log(
      `Merge Readiness Gate: ${rendered.verdict} @ ${rendered.headSha?.slice(0, 12) ?? 'unknown'} (blockers=${rendered.blockers.length})`
    );
    for (const b of rendered.blockers) console.error(`  - ${b}`);
    process.exit(rendered.mergeReady ? 0 : 1);
  } catch (err) {
    console.error(`render-pr-report error: ${err.message}`);
    process.exit(2);
  }
}
