#!/usr/bin/env node
// CI PR Evidence Contract Validator.
// Independently inspects the git diff (never trusts author-claimed tier) and validates
// PR body completeness, SHA freshness, independent review proof (local or CI AI review),
// and review signals. Writes contract-result.json and GitHub Actions outputs.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  adversarialAttackApplies,
  analyzeDiffSignals,
  classifyFiles,
  extractMarkdownSection,
  extractPrMeta,
  loadConfig,
  normalizeLf,
  parseAdversarialReport,
  parseReviewReport,
  runGit,
  shaMatches,
  tierApplies,
} from './lib/pr-verify-shared.mjs';

export function parseArgs(argv) {
  const opts = {
    base: null,
    head: 'HEAD',
    prBodyFile: null,
    commentsFile: null,
    out: null,
    repo: process.cwd(),
    config: null,
    trustedPr: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') opts.base = argv[++i];
    else if (a === '--head') opts.head = argv[++i];
    else if (a === '--pr-body-file') opts.prBodyFile = argv[++i];
    else if (a === '--comments-file') opts.commentsFile = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--repo') opts.repo = resolve(argv[++i]);
    else if (a === '--config') opts.config = argv[++i];
    else if (a === '--trusted-pr') opts.trustedPr = true;
    else if (a === '--untrusted-pr') opts.trustedPr = false;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

const TRUSTED_REVIEW_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

function isTrustedReviewComment(comment) {
  // Fail closed: only trust comments authored by github-actions[bot] or repository maintainers.
  if (!comment || typeof comment !== 'object') return false;
  if (comment.user?.login === 'github-actions[bot]') return true;
  if (TRUSTED_REVIEW_ASSOCIATIONS.has(String(comment.author_association ?? ''))) return true;
  return false;
}

function findCiAiReview(comments, headSha) {
  if (!Array.isArray(comments)) return null;
  // Walk newest first; prefer the newest trusted review matching HEAD so stale comments cannot shadow a fresh one.
  const ordered = [...comments].reverse();
  let newestStale = null;
  for (const c of ordered) {
    if (!isTrustedReviewComment(c)) continue;
    const body = c.body ?? '';
    if (!body.includes('ai-review-verdict:')) continue;
    const parsed = parseReviewReport(body);
    if (parsed.source === 'ci-ai-review') {
      const candidate = {
        ...parsed,
        freshForHead: shaMatches(parsed.reviewedSha, headSha),
        commentUrl: c.html_url ?? null,
      };
      if (candidate.freshForHead) return candidate;
      if (!newestStale) newestStale = candidate;
    }
  }
  return newestStale;
}

function findCiAdversarialAttack(comments, headSha) {
  if (!Array.isArray(comments)) return null;
  const ordered = [...comments].reverse();
  let newestStale = null;
  for (const c of ordered) {
    if (!isTrustedReviewComment(c)) continue;
    const body = c.body ?? '';
    if (!body.includes('adversarial-verdict:')) continue;
    const parsed = parseAdversarialReport(body);
    if (parsed.parsed) {
      const candidate = {
        ...parsed,
        freshForHead: shaMatches(parsed.reviewedSha, headSha),
        commentUrl: c.html_url ?? null,
      };
      if (candidate.freshForHead) return candidate;
      if (!newestStale) newestStale = candidate;
    }
  }
  return newestStale;
}

export function validatePrContract({
  repoRoot,
  configPath,
  baseSha,
  headSha,
  changedFiles,
  diffText,
  prBody,
  comments = [],
  trustedPr = true,
}) {
  const config = loadConfig(repoRoot, configPath);
  const classification = classifyFiles(changedFiles, config);
  const signals = analyzeDiffSignals(diffText, config);
  const tier = classification.tier;
  const isGuardChange = classification.isGuardChange;

  const blockers = [];
  const warnings = [];

  for (const err of signals.errors) {
    blockers.push(`Blocking test diff signal: ${err}`);
  }

  // 1. Validate required PR sections.
  const body = normalizeLf(prBody ?? '');
  const missingSections = [];
  for (const section of config.contract.requiredSections) {
    const content = extractMarkdownSection(body, section);
    if (!content) missingSections.push(section);
  }
  if (missingSections.length > 0) {
    blockers.push(`PR body missing or empty required section(s): ${missingSections.join(', ')}`);
  }

  // 2. Unchecked blocking items in PR body.
  const openBlockersInPr = body
    .split('\n')
    .filter((l) => /^\s*-\s*\[\s\]\s+.*\[BLOCKER\]/i.test(l));
  if (openBlockersInPr.length > 0) {
    blockers.push(`PR body contains ${openBlockersInPr.length} unchecked [BLOCKER] item(s).`);
  }

  // 3. Evidence section & SHA freshness.
  const meta = extractPrMeta(body);
  const finalVerification = extractMarkdownSection(body, 'Final verification');
  const requireEvidence = tierApplies(config.contract.requireEvidenceSectionOn, tier, isGuardChange);
  const requireFreshSha = tierApplies(config.contract.requireFreshHeadShaOn, tier, isGuardChange);

  const hasEvidenceBlock =
    /<summary>\s*Evidence:/i.test(body) || /^##\s+Evidence/im.test(body) || Boolean(meta);
  if (requireEvidence && !hasEvidenceBlock) {
    blockers.push(`PR body must include an Evidence report for ${tier}${isGuardChange ? '/GUARD' : ''}.`);
  }

  const citedSha =
    meta?.headSha ??
    finalVerification.match(/\bREADY\s*@\s*`?([0-9a-f]{7,40})`?/i)?.[1] ??
    null;

  if (!meta && /\bNOT_READY\s*@/i.test(finalVerification)) {
    blockers.push('PR Final verification reports NOT_READY (expected READY).');
  }

  let shaFresh = false;
  if (citedSha && shaMatches(citedSha, headSha)) {
    shaFresh = true;
  } else if (requireFreshSha) {
    blockers.push(
      `PR evidence SHA (${citedSha ? citedSha.slice(0, 12) : 'missing'}) does not match PR HEAD (${headSha.slice(
        0,
        12
      )}). Re-run \`pnpm verify:pr\` and update PR description.`
    );
  }

  if (meta && meta.verdict !== 'READY') {
    blockers.push(
      `Local PR verification metadata reports verdict "${meta.verdict ?? 'missing'}" (expected READY).`
    );
  }

  // 4. Independent review requirement (satisfied by EITHER fresh local review in meta OR fresh CI AI review comment).
  const requireReview = tierApplies(config.contract.requireIndependentReviewOn, tier, isGuardChange);
  const ciReview = findCiAiReview(comments, headSha);
  const localReview = meta?.independentReview ?? null;

  let reviewState = {
    required: requireReview,
    status: requireReview ? 'MISSING' : 'NOT_REQUIRED',
    source: null,
    reviewer: null,
    reviewedSha: null,
    p0Count: null,
    p1Count: null,
    p2Count: null,
    commentUrl: null,
  };

  if (requireReview) {
    if (ciReview && ciReview.freshForHead) {
      reviewState = {
        required: true,
        status: ciReview.blocking ? 'BLOCKED_FINDINGS' : 'PASS',
        source: 'ci-ai-review',
        reviewer: ciReview.reviewer,
        reviewedSha: ciReview.reviewedSha,
        p0Count: ciReview.p0Count,
        p1Count: ciReview.p1Count,
        p2Count: ciReview.p2Count,
        commentUrl: ciReview.commentUrl,
      };
      if (ciReview.blocking) {
        blockers.push(
          `CI independent review reported blocking findings on ${headSha.slice(0, 12)} (P0=${ciReview.p0Count}, P1=${ciReview.p1Count}).`
        );
      }
    } else if (
      trustedPr &&
      localReview &&
      localReview.status === 'PASS' &&
      shaMatches(localReview.reviewedSha, headSha) &&
      !localReview.blocking &&
      Number(localReview.p0Count ?? 0) === 0 &&
      Number(localReview.p1Count ?? 0) === 0
    ) {
      reviewState = {
        required: true,
        status: 'PASS',
        source: 'local-review',
        reviewer: localReview.reviewer ?? 'independent-reviewer',
        reviewedSha: localReview.reviewedSha,
        p0Count: localReview.p0Count ?? 0,
        p1Count: localReview.p1Count ?? 0,
        p2Count: localReview.p2Count ?? 0,
        commentUrl: null,
      };
    } else {
      const reason =
        !trustedPr && localReview
          ? 'Self-attested PR-body review metadata is not accepted on untrusted/fork PRs; require a trusted CI review verdict.'
          : ciReview && !ciReview.freshForHead
            ? `Latest CI review was for ${ciReview.reviewedSha?.slice(0, 12)}, not HEAD ${headSha.slice(0, 12)}.`
            : localReview && localReview.reviewedSha && !shaMatches(localReview.reviewedSha, headSha)
              ? `Attached local review was for ${localReview.reviewedSha.slice(0, 12)}, not HEAD ${headSha.slice(0, 12)}.`
              : 'No fresh independent review found for current HEAD.';
      reviewState.status = 'MISSING_OR_STALE';
      blockers.push(
        `Independent review required for ${tier}${isGuardChange ? '/GUARD' : ''}: ${reason} Run local independent-review + \`pnpm verify:pr\`, or comment \`/ai-review\`.`
      );
    }
  }

  // 4b. Adversarial Break-Test requirement (satisfied by fresh local metadata OR fresh trusted CI comment).
  const requireAttack = adversarialAttackApplies(config, classification, tier);
  const ciAttack = findCiAdversarialAttack(comments, headSha);
  const localAttack = meta?.adversarialAttack ?? null;

  let adversarialState = {
    required: requireAttack,
    status: requireAttack ? 'MISSING' : 'NOT_REQUIRED',
    source: null,
    target: null,
    reviewedSha: null,
    attacksRun: 0,
    breaksFound: 0,
    p0Count: 0,
    p1Count: 0,
    p2Count: 0,
    commentUrl: null,
  };

  if (requireAttack) {
    if (ciAttack && ciAttack.freshForHead) {
      adversarialState = {
        required: true,
        status: ciAttack.status,
        source: 'ci-adversarial-breaker',
        target: ciAttack.target,
        reviewedSha: ciAttack.reviewedSha,
        attacksRun: ciAttack.attacksRun,
        breaksFound: ciAttack.breaksFound,
        p0Count: ciAttack.p0Count,
        p1Count: ciAttack.p1Count,
        p2Count: ciAttack.p2Count,
        commentUrl: ciAttack.commentUrl,
      };
      if (ciAttack.status !== 'HELD' || ciAttack.blocking) {
        blockers.push(
          `Adversarial break-test did not hold on ${headSha.slice(0, 12)} (status=${ciAttack.status}, breaks=${ciAttack.breaksFound}, P0=${ciAttack.p0Count}, P1=${ciAttack.p1Count}).`
        );
      }
    } else if (
      trustedPr &&
      localAttack &&
      localAttack.status === 'HELD' &&
      shaMatches(localAttack.reviewedSha, headSha) &&
      !localAttack.blocking &&
      Number(localAttack.attacksRun ?? 0) > 0 &&
      Number(localAttack.p0Count ?? 0) === 0 &&
      Number(localAttack.p1Count ?? 0) === 0
    ) {
      adversarialState = {
        required: true,
        status: 'HELD',
        source: 'local-adversarial-breaker',
        target: localAttack.target ?? null,
        reviewedSha: localAttack.reviewedSha,
        attacksRun: Number(localAttack.attacksRun ?? 0),
        breaksFound: Number(localAttack.breaksFound ?? 0),
        p0Count: Number(localAttack.p0Count ?? 0),
        p1Count: Number(localAttack.p1Count ?? 0),
        p2Count: Number(localAttack.p2Count ?? 0),
        commentUrl: null,
      };
    } else {
      const reason =
        !trustedPr && localAttack
          ? 'Self-attested PR-body adversarial metadata is not accepted on untrusted/fork PRs; require a trusted CI verdict.'
          : localAttack && localAttack.status === 'BROKEN'
            ? `Feature was BROKEN by adversarial breaker (breaks=${localAttack.breaksFound}, P0=${localAttack.p0Count}, P1=${localAttack.p1Count}).`
            : localAttack && localAttack.reviewedSha && !shaMatches(localAttack.reviewedSha, headSha)
              ? `Attached adversarial report was for ${localAttack.reviewedSha.slice(0, 12)}, not HEAD ${headSha.slice(0, 12)}.`
              : 'No fresh adversarial break-test report (HELD) found for current HEAD.';
      adversarialState.status = localAttack?.status === 'BROKEN' ? 'BROKEN' : 'MISSING_OR_STALE';
      blockers.push(
        `Adversarial break-test required for ${tier}: ${reason} Run \`pnpm verify:pr\` to spawn a fresh breaker subagent.`
      );
    }
  }

  // 5. Docs-to-check justification.
  const hasDocsNoChangeJustification = /\bDocs:\s*no change\s*(?:—|--|-)\s*\S+/i.test(body);
  if (classification.docsToCheck.length > 0 && config.contract.requireDocsJustification) {
    if (!hasDocsNoChangeJustification) {
      const msg = `Owning doc(s) not updated for changed code (${classification.docsToCheck
        .map((d) => d.docs.join(' or '))
        .join('; ')}). Update docs or add "Docs: no change — <reason>" to the PR description.`;
      if (config.contract.blockOnDocsWarning) blockers.push(msg);
      else warnings.push(msg);
    }
  }

  for (const r of signals.removedTests) {
    warnings.push(`Removed test case: ${r.file}: ${r.title}`);
  }
  for (const s of signals.assertionSignals) {
    warnings.push(`Assertion signal: ${s}`);
  }
  for (const s of signals.skipsAdded) {
    warnings.push(`Allowed skip added: ${s.file}: ${s.reason}`);
  }
  for (const h of signals.codeHygiene) {
    warnings.push(`Code hygiene: ${h}`);
  }

  return {
    schema: 1,
    profile: config.profile,
    baseSha,
    headSha,
    tier,
    isGuardChange,
    passed: blockers.length === 0,
    shaFresh,
    citedSha,
    changedFiles,
    classification,
    signals,
    review: reviewState,
    adversarialAttack: adversarialState,
    blockers,
    warnings,
    hasDocsNoChangeJustification,
    generatedAt: new Date().toISOString(),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts.base) throw new Error('--base <sha-or-ref> is required');
    const baseSha = runGit(opts.repo, ['rev-parse', opts.base]);
    const headSha = runGit(opts.repo, ['rev-parse', opts.head]);
    const changedFiles = runGit(opts.repo, ['diff', '--name-only', `${baseSha}...${headSha}`])
      .split('\n')
      .map((f) => f.trim())
      .filter(Boolean);
    const diffText = runGit(opts.repo, ['diff', '--unified=0', '--no-color', `${baseSha}...${headSha}`]);
    const prBody = opts.prBodyFile && existsSync(opts.prBodyFile) ? readFileSync(opts.prBodyFile, 'utf8') : '';
    const comments =
      opts.commentsFile && existsSync(opts.commentsFile)
        ? JSON.parse(readFileSync(opts.commentsFile, 'utf8'))
        : [];

    const result = validatePrContract({
      repoRoot: opts.repo,
      configPath: opts.config,
      baseSha,
      headSha,
      changedFiles,
      diffText,
      prBody,
      comments,
      trustedPr: opts.trustedPr,
    });

    if (opts.out) {
      writeFileSync(opts.out, JSON.stringify(result, null, 2) + '\n');
    }
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        [
          `tier=${result.tier}`,
          `t2=${result.tier === 'T2' ? 'true' : 'false'}`,
          `guard=${result.isGuardChange ? 'true' : 'false'}`,
          `needs_integration=${result.tier === 'T2' || result.classification.scopes.includes('api') || result.classification.scopes.includes('migrations') ? 'true' : 'false'}`,
          `docs_only=${result.classification.docsOnly ? 'true' : 'false'}`,
          `contract_passed=${result.passed ? 'true' : 'false'}`,
        ].join('\n') + '\n'
      );
    }

    console.log(
      `PR Contract: ${result.passed ? 'PASS' : 'FAIL'} (tier=${result.tier}${
        result.isGuardChange ? '+GUARD' : ''
      }, blockers=${result.blockers.length}, warnings=${result.warnings.length})`
    );
    for (const b of result.blockers) console.error(`  [BLOCKER] ${b}`);
    for (const w of result.warnings) console.log(`  [WARN] ${w}`);
    process.exit(result.passed ? 0 : 1);
  } catch (err) {
    console.error(`verify-pr-contract error: ${err.message}`);
    process.exit(2);
  }
}
