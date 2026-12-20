#!/usr/bin/env node
// Shared, dependency-free primitives for local PR verification, CI contract validation,
// sticky PR report rendering, and PreToolUse safety hooks.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const TIER_ORDER = { T0: 0, T1: 1, T2: 2 };

export function maxTier(a, b) {
  const va = TIER_ORDER[a] ?? 0;
  const vb = TIER_ORDER[b] ?? 0;
  return va >= vb ? (a || 'T0') : b;
}

export function normalizeLf(text) {
  return String(text ?? '').replaceAll('\r\n', '\n');
}

export function sha256Text(text) {
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex');
}

export function loadConfig(repoRoot, explicitPath) {
  const configPath = explicitPath ? resolve(explicitPath) : join(repoRoot, 'pr-verify.config.json');
  if (!existsSync(configPath)) {
    throw new Error(`Missing PR verification config: ${configPath}`);
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  return {
    profile: raw.profile ?? 'core',
    baseBranch: raw.baseBranch ?? 'main',
    reportMarker: raw.reportMarker ?? '<!-- pr-verification-report -->',
    t2Paths: (raw.t2Paths ?? []).map((p) => new RegExp(p)),
    guardPaths: (raw.guardPaths ?? []).map((p) => new RegExp(p)),
    protectedEditPaths: (raw.protectedEditPaths ?? []).map((p) => new RegExp(p, 'i')),
    docOwners: (raw.docOwners ?? []).map((d) => ({ pattern: new RegExp(d.pattern), docs: d.docs })),
    appSourcePattern: new RegExp(raw.appSourcePattern ?? '^(apps/[^/]+/|src/).*\\.[cm]?[jt]sx?$'),
    testFilePattern: new RegExp(raw.testFilePattern ?? '(^|/)test/|\\.(spec|test)\\.[cm]?[jt]sx?$'),
    scopeMatchers: Object.fromEntries(
      Object.entries(raw.scopeMatchers ?? {}).map(([k, v]) => [k, new RegExp(v)])
    ),
    checks: raw.checks ?? [],
    contract: {
      requiredSections: raw.contract?.requiredSections ?? ['What and why', 'Final verification'],
      requireEvidenceSectionOn: raw.contract?.requireEvidenceSectionOn ?? ['T1', 'T2', 'GUARD'],
      requireFreshHeadShaOn: raw.contract?.requireFreshHeadShaOn ?? ['T1', 'T2', 'GUARD'],
      requireIndependentReviewOn: raw.contract?.requireIndependentReviewOn ?? ['T2', 'GUARD'],
      requireAdversarialAttackOn: raw.contract?.requireAdversarialAttackOn ?? ['T2'],
      requireEpicHashMatchOn: raw.contract?.requireEpicHashMatchOn ?? ['T2'],
      requireDocsJustification: Boolean(raw.contract?.requireDocsJustification),
      blockOnDocsWarning: Boolean(raw.contract?.blockOnDocsWarning),
    },
    adversarialAttack: {
      enabled: raw.adversarialAttack?.enabled ?? true,
      scopes: raw.adversarialAttack?.scopes ?? ['all'],
      autoSpawn: raw.adversarialAttack?.autoSpawn ?? true,
      runner: raw.adversarialAttack?.runner ?? 'claude',
      runnerCommand: raw.adversarialAttack?.runnerCommand ?? null,
      model: raw.adversarialAttack?.model ?? null,
      targetUrlEnv: raw.adversarialAttack?.targetUrlEnv ?? 'VERIFY_APP_URL',
      defaultTargetUrl: raw.adversarialAttack?.defaultTargetUrl ?? 'http://localhost:3000',
      startCommand: raw.adversarialAttack?.startCommand ?? null,
      readyUrl: raw.adversarialAttack?.readyUrl ?? null,
      startupTimeoutMs: raw.adversarialAttack?.startupTimeoutMs ?? 30_000,
      timeoutMs: raw.adversarialAttack?.timeoutMs ?? 300_000,
    },
    raw,
  };
}

export function runGit(repoRoot, args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 256 << 20,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function resolveCommonRepoRoot(repoRoot) {
  try {
    const commonDir = runGit(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (commonDir) return dirname(commonDir);
  } catch {
    // Fall back to provided repoRoot when not inside a git repository.
  }
  return repoRoot;
}

export function classifyFiles(files, config) {
  const normalized = files.map((f) => f.replaceAll('\\', '/')).filter(Boolean);
  const t2Files = normalized.filter((f) => config.t2Paths.some((re) => re.test(f)));
  const guardFiles = normalized.filter((f) => config.guardPaths.some((re) => re.test(f)));

  const scopes = new Set(['all']);
  for (const [scopeName, regex] of Object.entries(config.scopeMatchers)) {
    if (normalized.some((f) => regex.test(f))) scopes.add(scopeName);
  }
  if (t2Files.length > 0) scopes.add('t2');
  if (guardFiles.length > 0) scopes.add('guard');

  const skillsRegex = config.scopeMatchers.skills;
  const docsOnly =
    normalized.length > 0 &&
    normalized.every(
      (f) =>
        /\.(md|txt)$/i.test(f) &&
        !config.guardPaths.some((re) => re.test(f)) &&
        !(skillsRegex && skillsRegex.test(f))
    );

  let tier = 'T0';
  if (t2Files.length > 0) {
    tier = 'T2';
  } else if (normalized.length > 0 && !docsOnly) {
    tier = 'T1';
  }

  const changedSet = new Set(normalized);
  const docsToCheck = config.docOwners
    .map(({ pattern, docs }) => ({
      files: normalized.filter((f) => pattern.test(f) && !config.testFilePattern.test(f)),
      docs,
    }))
    .filter((entry) => entry.files.length > 0 && !entry.docs.some((d) => changedSet.has(d)));

  return {
    tier,
    isGuardChange: guardFiles.length > 0,
    t2Files,
    guardFiles,
    scopes: [...scopes].sort(),
    docsToCheck,
    docsOnly,
  };
}

// Preserves the test-diff and code-hygiene checks from fintech/scripts/check-pr-review-signals.mjs.
const DEBUG_OUTPUT = /\bconsole\.(?:log|debug)\(|^\s*debugger\s*;?\s*$/;
const UNTRACKED_TODO = /\b(?:TODO|FIXME|XXX)\b/;
const ISSUE_LINK = /#\d+|\/issues\/\d+/;
const FOCUS = /\b(?:it|test|describe)\.only\b|\bf(?:it|describe)\(/;
const SKIP = /\b(?:it|test|describe)\.skip\b|\bx(?:it|test|describe)\(/;
const ENV_GATE =
  /^\s*const\s+\w+\s*=\s*process\.env\.RUN_[A-Z0-9_]+\s*===\s*'1'(?:\s*&&\s*process\.env\.RUN_[A-Z0-9_]+\s*===\s*'1')*\s*\?\s*(describe|it|test)\s*:\s*\1\.skip\s*;?\s*$/;
const ALLOW_SKIP = /\/\/\s*allow-skip:\s*(\S.*)$/;
export const isEnvGate = (line) => ENV_GATE.test(line);
export const skipReason = (line) => line.match(ALLOW_SKIP)?.[1]?.trim() ?? null;
const ASSERTION = /\bexpect\(|\bassert(?:\.\w+)?\(/g;
const WEAK_MATCHER = /\.(toBeDefined|toBeTruthy|toBeFalsy)\(\)|expect\.anything\(\)|\.toHaveBeenCalled\(\)/;
const TEST_TITLE = /\b(?:it|test)\(\s*(['"`])(.+?)\1/;

export function analyzeDiffSignals(diffText, config) {
  const errors = [];
  const addedTitles = new Set();
  const removedTitles = [];
  const assertionCounts = new Map();
  const weakMatchers = [];
  const skipsAdded = [];
  const codeHygiene = [];

  const bumpAssertions = (file, key, body) => {
    const entry = assertionCounts.get(file) ?? { added: 0, removed: 0 };
    entry[key] += (body.match(ASSERTION) ?? []).length;
    assertionCounts.set(file, entry);
  };

  let file = null;
  for (const line of normalizeLf(diffText).split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4).replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('--- ') || !file) continue;

    const isTest = config.testFilePattern.test(file);
    const isApp = config.appSourcePattern.test(file);
    const body = line.slice(1);

    if (line.startsWith('+') && isApp && !isTest) {
      if (DEBUG_OUTPUT.test(body)) {
        codeHygiene.push(`${file}: debug output added: ${body.trim()}`);
      }
      if (UNTRACKED_TODO.test(body) && !ISSUE_LINK.test(body)) {
        codeHygiene.push(`${file}: TODO/FIXME without an issue link: ${body.trim()}`);
      }
    }

    if (!isTest) continue;

    if (line.startsWith('+')) {
      if (FOCUS.test(body)) {
        errors.push(`${file}: focused test added: ${body.trim()}`);
      } else if (SKIP.test(body) && !ENV_GATE.test(body)) {
        const reason = body.match(ALLOW_SKIP)?.[1]?.trim() ?? null;
        if (reason) {
          skipsAdded.push({ file, reason, line: body.trim() });
        } else {
          errors.push(
            `${file}: skipped test added without env-gate alias or "// allow-skip: <reason>": ${body.trim()}`
          );
        }
      }
      if (WEAK_MATCHER.test(body)) {
        weakMatchers.push({ file, line: body.trim() });
      }
      bumpAssertions(file, 'added', body);
      const titleMatch = body.match(TEST_TITLE);
      if (titleMatch) addedTitles.add(titleMatch[2]);
    } else if (line.startsWith('-')) {
      bumpAssertions(file, 'removed', body);
      const titleMatch = body.match(TEST_TITLE);
      if (titleMatch) removedTitles.push({ file, title: titleMatch[2] });
    }
  }

  const assertionSignals = [
    ...[...assertionCounts]
      .filter(([, c]) => c.removed > c.added)
      .map(
        ([f, c]) =>
          `${f}: ${c.removed - c.added} assertion(s) removed net (${c.removed} removed, ${c.added} added)`
      ),
    ...weakMatchers.map((w) => `${w.file}: weak matcher added: ${w.line}`),
  ];

  const removedTests = removedTitles.filter((r) => !addedTitles.has(r.title));

  return {
    errors,
    removedTests,
    assertionSignals,
    skipsAdded,
    codeHygiene,
  };
}

export function extractAcceptanceCriteria(epicMarkdown) {
  const ids = new Set();
  for (const match of normalizeLf(epicMarkdown).matchAll(/\b(AC\d+)\b/g)) {
    ids.add(match[1]);
  }
  return [...ids];
}

export function findOpenBlockingTodos(todoMarkdown) {
  const open = [];
  let inBlockingSection = false;
  for (const rawLine of normalizeLf(todoMarkdown).split('\n')) {
    const line = rawLine.trim();
    if (/^#{1,6}\s+/.test(line)) {
      inBlockingSection = /blocking/i.test(line);
      continue;
    }
    if (/^-\s*\[\s\]\s+/.test(line)) {
      if (inBlockingSection || /\[BLOCKER\]/i.test(line)) {
        open.push(line.replace(/^-\s*\[\s\]\s+/, '').trim());
      }
    }
  }
  return open;
}

function stripFencedCodeBlocks(text) {
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of normalizeLf(text).split('\n')) {
    const trimmed = line.trim();
    if (!fenceChar) {
      // CommonMark Section 4.5: backtick fence info strings cannot contain backticks
      // (prevents line-start inline code spans like ```` ```foo``` ```` from opening an unclosed fence).
      const open = trimmed.match(/^(?:(`{3,})[^`]*|(~{3,}).*)$/);
      if (open) {
        const fence = open[1] ?? open[2];
        fenceChar = fence[0];
        fenceLen = fence.length;
        continue;
      }
      out.push(line);
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join('\n');
}

function extractLastHtmlJson(text, tag) {
  // Match standalone verdict lines only (outside fenced code blocks) so inline backticks
  // or prose citations can never hijack local or CI verdicts.
  const re = new RegExp(`^[ \\t]*<!--\\s*${tag}:\\s*(\\{[\\s\\S]*?\\})\\s*-->[ \\t]*$`, 'gm');
  const matches = [...stripFencedCodeBlocks(text).matchAll(re)];
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(matches[i][1]);
    } catch {
      // Keep scanning earlier blocks if the last one is malformed.
    }
  }
  return null;
}

function parseNonNegInt(value, fallback = null) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function parseReviewReport(markdown) {
  const text = normalizeLf(markdown);

  // Support structured AI review comment JSON first (use the LAST valid block to prevent quote hijacking).
  const parsedJson = extractLastHtmlJson(text, 'ai-review-verdict');
  if (parsedJson) {
    const p0Count = parseNonNegInt(parsedJson.p0, 0);
    const p1Count = parseNonNegInt(parsedJson.p1, 0);
    const p2Count = parseNonNegInt(parsedJson.p2, 0);
    const invalidNumbers = p0Count === null || p1Count === null || p2Count === null;
    return {
      source: 'ci-ai-review',
      reviewedSha: parsedJson.sha ? String(parsedJson.sha).toLowerCase() : null,
      briefSha: parsedJson.briefSha ? String(parsedJson.briefSha).toLowerCase() : null,
      reviewer: parsedJson.reviewer ?? 'ci-independent-reviewer',
      p0Count: p0Count ?? 0,
      p1Count: p1Count ?? 0,
      p2Count: p2Count ?? 0,
      explicitlyBlocking: Boolean(parsedJson.blocking),
      blocking:
        invalidNumbers ||
        Boolean(parsedJson.blocking) ||
        p0Count > 0 ||
        p1Count > 0,
    };
  }

  const reviewedSha =
    text.match(/^Reviewed SHA:\s*([0-9a-f]{7,40})\b/im)?.[1]?.toLowerCase() ?? null;
  const briefSha =
    text.match(/^Brief:\s*([0-9a-f]{64})\b/im)?.[1]?.toLowerCase() ?? null;
  const reviewer = text.match(/^Reviewer:\s*(.+)$/im)?.[1]?.trim() ?? 'independent-reviewer';

  // Count concrete P0/P1/P2 findings across inline tags, Markdown tables, and heading-grouped
  // sections (`### P1 Findings`, including nested `####` subheadings and scoped tables),
  // while ignoring fenced code blocks and zero-finding summaries.
  let p0Count = 0;
  let p1Count = 0;
  let p2Count = 0;
  let currentSectionSeverity = null;
  let currentSectionLevel = 0;
  let sectionListIndent = null;
  let fenceChar = null;
  let fenceLen = 0;

  const bumpSeverity = (sev) => {
    if (sev === 'P0') p0Count++;
    else if (sev === 'P1') p1Count++;
    else if (sev === 'P2') p2Count++;
  };

  const stripEmphasis = (s) =>
    String(s ?? '')
      .replace(/[*_`]/g, '')
      .trim();

  const zeroFindingRe =
    /^(?:0|none|n\/a|nil|nothing|none\s+found|no\s+(?:p[012]\s+)?(?:findings?|issues?|blockers?|regressions?|bugs?)(?:\s+found)?)(?:\s*\([^)]*\))?\.?$/i;
  const qualifierWord = '(?:critical|high|major|minor|blocking|non-blocking|optional|advisory)';
  const headingLabelOnlyRe = new RegExp(
    `^(?:(?:${qualifierWord}\\s+)?(?:findings?|issues?|blockers?|items?|notes?|warnings?|bugs?|${qualifierWord})?(?:\\s*\\(\\s*(?:${qualifierWord}|0|none|n\\/a|findings?|issues?|blockers?)\\s*\\))?)\\s*(?:[:\\u2014\\u2013-]\\s*(?:0|none|n\\/a|none\\s+found)?)?\\.?$`,
    'i'
  );
  const tableHeaderCellRe =
    /^(?:#|id|no\.?|severity|level|priority|file(?:\s*[:/]\s*line)?|location|path|issue|finding|description|summary|details?|impact|scenario|fix|status|notes?)$/i;
  const headerMetaRe = /^(?:Reviewed SHA|Brief|Reviewer|Branch|Date|Model|Blocking|Verdict)\s*:/i;

  const headingRe = /^(#{1,6})\s+(.*)$/;
  const listItemRe = /^(\s*)(?:[-*]|\d+\.)\s+(.*)$/;
  const severityPrefixRe = /^(?:[*_`[])*?(P[012])(?:[*_`\]])*(?:\s*([:\u2014\u2013-])|\s+)(.*)$/;
  const formattedSeverityStartRe = /^(?:[*_`[])+(P[012])(?:[*_`\]])*(?:\s*[:\u2014\u2013-]|\s+)(.*)$/;
  const delimitedSeverityStartRe = /^(P[012])\s*[:\u2014\u2013-]\s*(.*)$/;

  const nonHeaderBodyLines = [];
  const unfencedLines = [];

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!fenceChar) {
      // CommonMark Section 4.5: backtick fence info strings cannot contain backticks.
      const openFence = trimmed.match(/^(?:(`{3,})[^`]*|(~{3,}).*)$/);
      if (openFence) {
        const fence = openFence[1] ?? openFence[2];
        fenceChar = fence[0];
        fenceLen = fence.length;
        continue;
      }
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (!trimmed) continue;

    unfencedLines.push(rawLine);

    const plainTrimmed = stripEmphasis(trimmed);
    if (!headerMetaRe.test(plainTrimmed) && !/^---+$/.test(trimmed)) {
      nonHeaderBodyLines.push(trimmed);
    }

    // 1) Headings: track heading depth so nested subheadings (`#### 1. Issue`) under `### P1 Findings`
    //    count as findings instead of resetting `currentSectionSeverity`.
    const headingMatch = trimmed.match(headingRe);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      const sevInHeading = headingText.match(/^(?:[*_`[])*?(P[012])(?:[*_`\]])*(?:\s*[:\u2014\u2013-]|\s+|$)(.*)$/);
      if (sevInHeading) {
        const sev = sevInHeading[1];
        const rest = stripEmphasis(sevInHeading[2].replace(/^[:\u2014\u2013-\s]+/, ''));
        const isLabelHeading = headingLabelOnlyRe.test(rest);
        const headingDeclaresZero =
          zeroFindingRe.test(rest) ||
          (isLabelHeading && /[:\u2014\u2013-]\s*(?:0|none|n\/a|none\s+found)\.?$/i.test(rest));
        if (headingDeclaresZero) {
          currentSectionSeverity = null;
          currentSectionLevel = 0;
          sectionListIndent = null;
        } else {
          // Preserve outer section level when a nested subheading repeats the same severity (e.g. `#### P1: ...` under `### P1 Findings`).
          if (!(sev === currentSectionSeverity && level > currentSectionLevel)) {
            currentSectionSeverity = sev;
            currentSectionLevel = level;
            sectionListIndent = null;
          }
          if (rest && !isLabelHeading) {
            bumpSeverity(sev);
          }
        }
      } else if (currentSectionSeverity && level > currentSectionLevel) {
        const cleanHeading = stripEmphasis(headingText);
        if (zeroFindingRe.test(cleanHeading)) {
          currentSectionSeverity = null;
          currentSectionLevel = 0;
          sectionListIndent = null;
        } else if (cleanHeading && !headingLabelOnlyRe.test(cleanHeading)) {
          bumpSeverity(currentSectionSeverity);
        }
      } else {
        currentSectionSeverity = null;
        currentSectionLevel = 0;
        sectionListIndent = null;
      }
      continue;
    }

    // 2) Markdown table rows: `| P1 | file:line | description |` OR scoped rows under `### P1 Findings`.
    if (/^\|.+\|$/.test(trimmed)) {
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map((c) => stripEmphasis(c).replace(/^\[|\]$/g, '').trim());
      if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
      const sevIdx = cells.findIndex((c) => /^P[012]$/.test(c));
      if (sevIdx !== -1) {
        const rest = cells
          .filter((_, idx) => idx !== sevIdx)
          .join(' ')
          .trim();
        if (rest && !zeroFindingRe.test(rest)) {
          bumpSeverity(cells[sevIdx]);
        }
      } else if (currentSectionSeverity) {
        const nonEmptyCells = cells.filter(Boolean);
        const isHeaderRow =
          nonEmptyCells.length > 0 && nonEmptyCells.every((c) => tableHeaderCellRe.test(c));
        const joined = nonEmptyCells.join(' ').trim();
        if (!isHeaderRow && joined) {
          if (zeroFindingRe.test(joined)) {
            currentSectionSeverity = null;
            currentSectionLevel = 0;
            sectionListIndent = null;
          } else {
            bumpSeverity(currentSectionSeverity);
          }
        }
      }
      continue;
    }

    // 3) List items (`- **[P1] ...`, `1. **P1**: ...`, or top-level bullets under `### P1 Findings`).
    const listMatch = rawLine.match(listItemRe);
    if (listMatch) {
      const indent = listMatch[1].length;
      const itemBody = listMatch[2].trim();
      const sevMatch = itemBody.match(severityPrefixRe);
      if (sevMatch) {
        const rest = stripEmphasis(sevMatch[3].replace(/^[:\u2014\u2013-\s]+/, ''));
        if (rest && !zeroFindingRe.test(rest)) {
          bumpSeverity(sevMatch[1]);
        }
      } else if (currentSectionSeverity) {
        if (sectionListIndent === null || indent < sectionListIndent) {
          sectionListIndent = indent;
        }
        if (indent === sectionListIndent) {
          const cleanItem = stripEmphasis(itemBody);
          if (zeroFindingRe.test(cleanItem)) {
            currentSectionSeverity = null;
            currentSectionLevel = 0;
            sectionListIndent = null;
          } else if (cleanItem && !headerMetaRe.test(cleanItem)) {
            bumpSeverity(currentSectionSeverity);
          }
        }
      }
      continue;
    }

    // 4) Non-list inline severity lines (`**P1**: ...`, `[P1] ...`, `P1: ...` — ignores prose like `P1 issues were fixed`).
    const inlineStart =
      trimmed.match(formattedSeverityStartRe) ?? trimmed.match(delimitedSeverityStartRe);
    if (inlineStart) {
      const rest = stripEmphasis(inlineStart[2].replace(/^[:\u2014\u2013-\s]+/, ''));
      if (rest && !zeroFindingRe.test(rest)) {
        bumpSeverity(inlineStart[1]);
      }
      continue;
    }

    // 5) Non-list top-level prose directly under a `### P0/P1/P2` section heading.
    if (currentSectionSeverity && !/^\s/.test(rawLine) && !/^---+$/.test(trimmed)) {
      if (zeroFindingRe.test(plainTrimmed)) {
        currentSectionSeverity = null;
        currentSectionLevel = 0;
        sectionListIndent = null;
      } else if (!headerMetaRe.test(plainTrimmed)) {
        bumpSeverity(currentSectionSeverity);
      }
    }
  }

  // Evaluate verdict declarations strictly on unfenced text (ignoring quoted examples in code fences).
  const plainText = unfencedLines.join('\n').replace(/[*_`]/g, '');
  const blockingHeaders = [
    ...plainText.matchAll(/^\s*(?:[-*]\s*)?Blocking\s*:\s*(yes|true|no|false|none)\b/gim),
  ].map((m) => m[1].toLowerCase());

  const hasBlockingHeader = blockingHeaders.some((v) => v === 'yes' || v === 'true');
  const hasCleanHeader =
    !hasBlockingHeader && blockingHeaders.some((v) => v === 'no' || v === 'false' || v === 'none');

  // Exclude negated forms ("nothing is blocking", "non-blocking findings: 1") directly so
  // non-blocking notes neither cause false positives nor cancel out real blocking findings.
  const hasBlockingPhrase =
    /(?<!\b(?:nothing|not|non|no)[\s-]+)(?<!\bis\s+not\s+)\b(?:blocking\s*:\s*(?:yes|true)|is\s+blocking|blocking\s+findings?\s*[:(]\s*[1-9]\d*|[1-9]\d*\s+blocking\s+(?:findings?|issues?|bugs?|items?))\b/i.test(
      plainText
    );
  // Require a whole-review clean verdict phrase (do NOT treat per-item "(not blocking)" as whole-review approval).
  const hasCleanVerdictPhrase =
    /\b(?:no\s+blocking\s+(?:findings?|issues?|items?)|nothing\s+is\s+blocking|non-blocking\s+only|0\s+blocking|blocking\s*:\s*(?:none|no|false))\b/i.test(
      plainText
    );

  const explicitlyBlocking = hasBlockingHeader || hasBlockingPhrase;
  const emptyBody = nonHeaderBodyLines.length === 0 && blockingHeaders.length === 0;
  const hasExplicitCleanSignal = !explicitlyBlocking && (hasCleanHeader || hasCleanVerdictPhrase);

  return {
    source: 'local-review',
    reviewedSha,
    briefSha,
    reviewer,
    p0Count,
    p1Count,
    p2Count,
    emptyBody,
    explicitlyBlocking,
    hasExplicitCleanSignal,
    blocking: emptyBody || explicitlyBlocking || p0Count > 0 || p1Count > 0 || !hasExplicitCleanSignal,
  };
}

export function parseAdversarialReport(markdown) {
  const text = normalizeLf(markdown);

  const headerSha =
    text.match(/^Reviewed SHA:\s*([0-9a-f]{7,40})\b/im)?.[1]?.toLowerCase() ?? null;
  const headerBrief =
    text.match(/^Brief:\s*([0-9a-f]{64})\b/im)?.[1]?.toLowerCase() ?? null;

  // Use the LAST valid verdict block so quoted diff lines or prompt examples cannot hijack the verdict.
  const parsed = extractLastHtmlJson(text, 'adversarial-verdict');
  if (parsed) {
    const p0Count = parseNonNegInt(parsed.p0, 0);
    const p1Count = parseNonNegInt(parsed.p1, 0);
    const p2Count = parseNonNegInt(parsed.p2, 0);
    const attacksRun = parseNonNegInt(parsed.attacksRun, null);
    const breaksFound = parseNonNegInt(
      parsed.breaksFound,
      p0Count !== null && p1Count !== null && p2Count !== null ? p0Count + p1Count + p2Count : null
    );
    const invalidNumbers =
      p0Count === null ||
      p1Count === null ||
      p2Count === null ||
      attacksRun === null ||
      breaksFound === null;

    let status = String(parsed.status ?? 'NOT_RUN').toUpperCase();
    if (!['HELD', 'BROKEN', 'NOT_RUN'].includes(status)) status = 'NOT_RUN';
    if (invalidNumbers) status = 'NOT_RUN';

    const blocking =
      invalidNumbers ||
      Boolean(parsed.blocking) ||
      status === 'BROKEN' ||
      status === 'NOT_RUN' ||
      p0Count > 0 ||
      p1Count > 0;
    if (status === 'HELD' && (attacksRun <= 0 || blocking)) {
      status = blocking && (breaksFound ?? 0) > 0 ? 'BROKEN' : 'NOT_RUN';
    }
    return {
      parsed: true,
      reviewedSha: parsed.sha ? String(parsed.sha).toLowerCase() : headerSha,
      briefSha: parsed.briefSha ? String(parsed.briefSha).toLowerCase() : headerBrief,
      agent: parsed.agent ?? 'adversarial-breaker',
      target: parsed.target ?? null,
      status,
      attacksRun: attacksRun ?? 0,
      breaksFound: breaksFound ?? 0,
      p0Count: p0Count ?? 0,
      p1Count: p1Count ?? 0,
      p2Count: p2Count ?? 0,
      blocking,
      summary: invalidNumbers
        ? 'Invalid non-numeric field(s) in adversarial-verdict JSON.'
        : (parsed.summary ?? null),
    };
  }

  return {
    parsed: false,
    reviewedSha: headerSha,
    briefSha: headerBrief,
    agent: 'adversarial-breaker',
    target: null,
    status: 'NOT_RUN',
    attacksRun: 0,
    breaksFound: 0,
    p0Count: 0,
    p1Count: 0,
    p2Count: 0,
    blocking: true,
    summary: 'Missing or invalid <!-- adversarial-verdict: {...} --> JSON block.',
  };
}

export function shaMatches(candidate, fullSha) {
  if (!candidate || !fullSha) return false;
  const a = String(candidate).trim().toLowerCase();
  const b = String(fullSha).trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(a)) return false;
  return b.startsWith(a) || a.startsWith(b);
}

export function extractPrMeta(prBody) {
  const match = normalizeLf(prBody).match(/<!--\s*pr-evidence-meta:\s*(\{[\s\S]*?\})\s*-->/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export function extractMarkdownSection(markdown, headingTitle) {
  const lines = normalizeLf(markdown).split('\n');
  const escaped = headingTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(`^##\\s+${escaped}\\s*$`, 'i');
  let capturing = false;
  const collected = [];
  for (const line of lines) {
    if (headerRe.test(line.trim())) {
      capturing = true;
      continue;
    }
    if (capturing && /^##\s+/.test(line.trim())) {
      break;
    }
    if (capturing) collected.push(line);
  }
  const body = collected
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
  return body;
}

export function tierApplies(requiredList, tier, isGuardChange) {
  if (!Array.isArray(requiredList)) return false;
  if (requiredList.includes(tier)) return true;
  if (isGuardChange && requiredList.includes('GUARD')) return true;
  return false;
}

export function adversarialAttackApplies(config, classification, effectiveTier) {
  if (config.adversarialAttack?.enabled === false) return false;
  if (!tierApplies(config.contract.requireAdversarialAttackOn, effectiveTier, classification.isGuardChange)) {
    return false;
  }
  const requiredScopes = config.adversarialAttack?.scopes;
  if (!Array.isArray(requiredScopes) || requiredScopes.length === 0 || requiredScopes.includes('all')) {
    return true;
  }
  const activeScopes = new Set(classification.scopes ?? []);
  return requiredScopes.some((scope) => activeScopes.has(scope));
}
