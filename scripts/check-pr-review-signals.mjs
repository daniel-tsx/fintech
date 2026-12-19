#!/usr/bin/env node
// PR review signals CLI & library adapter.
// Delegates path classification and diff signal rules to pr-verify.config.json + scripts/lib/pr-verify-shared.mjs
// so T2_PATHS, GUARD_PATHS, DOC_OWNERS, and test/hygiene regexes have one single source of truth.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeDiffSignals, classifyFiles, loadConfig } from './lib/pr-verify-shared.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = loadConfig(REPO_ROOT);

export const T2_PATHS = CONFIG.t2Paths;
export const GUARD_PATHS = CONFIG.guardPaths;
export const DOC_OWNERS = CONFIG.docOwners.map(({ pattern, docs }) => [pattern, docs]);

const ENV_GATE =
  /^\s*const\s+\w+\s*=\s*process\.env\.RUN_[A-Z0-9_]+\s*===\s*'1'(?:\s*&&\s*process\.env\.RUN_[A-Z0-9_]+\s*===\s*'1')*\s*\?\s*(describe|it|test)\s*:\s*\1\.skip\s*;?\s*$/;
const ALLOW_SKIP = /\/\/\s*allow-skip:\s*(\S.*)$/;

export const isEnvGate = (line) => ENV_GATE.test(line);
export const skipReason = (line) => line.match(ALLOW_SKIP)?.[1].trim() ?? null;

export function guardFiles(files) {
  return classifyFiles(files, CONFIG).guardFiles;
}

export function t2Files(files) {
  return classifyFiles(files, CONFIG).t2Files;
}

/** Areas whose code changed while none of their owning documents did. */
export function docsToCheck(files) {
  return classifyFiles(files, CONFIG).docsToCheck;
}

/** Added lines in application source (tests excluded) with debug output or a TODO/FIXME/XXX lacking an issue link. */
export function codeHygiene(diff) {
  return analyzeDiffSignals(diff, CONFIG).codeHygiene;
}

/** diff: `git diff --unified=0` text. Returns { errors, removedTests, assertionSignals, skipsAdded }. */
export function analyzeTestDiff(diff) {
  const { errors, removedTests, assertionSignals, skipsAdded } = analyzeDiffSignals(diff, CONFIG);
  return { errors, removedTests, assertionSignals, skipsAdded };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [base, head = 'HEAD'] = process.argv.slice(2);
  if (!base) {
    console.error('Usage: node scripts/check-pr-review-signals.mjs <base-ref> [head-ref]');
    process.exit(2);
  }
  const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 256 << 20 });
  const files = git('diff', '--name-only', base, head).split('\n').filter(Boolean);
  const t2 = t2Files(files);
  const guards = guardFiles(files);
  const diff = git('diff', '--unified=0', '--no-color', base, head);
  const { errors, removedTests, assertionSignals, skipsAdded } = analyzeTestDiff(diff);
  const docs = docsToCheck(files);
  const hygiene = codeHygiene(diff);

  const lines = ['## Review signals', ''];
  lines.push(
    t2.length
      ? `**T2 area touched** — read these files carefully:\n${t2.map((f) => `- \`${f}\``).join('\n')}`
      : 'No T2-area files changed.'
  );
  if (guards.length) {
    lines.push('', `**CI or guard change** — needs an independent reviewer:\n${guards.map((f) => `- \`${f}\``).join('\n')}`);
  }
  if (skipsAdded.length) {
    lines.push('', `**Skips added** — approve each reason:\n${skipsAdded.map((s) => `- \`${s.file}\`: ${s.reason}`).join('\n')}`);
  }
  if (removedTests.length) {
    lines.push('', `**Removed test cases** — confirm each removal is intended:\n${removedTests.map((r) => `- \`${r.file}\`: ${r.title}`).join('\n')}`);
  }
  if (assertionSignals.length) {
    lines.push('', `**Assertion changes** — check that tests were not weakened:\n${assertionSignals.map((s) => `- ${s}`).join('\n')}`);
  }
  if (docs.length) {
    lines.push(
      '',
      `**Docs to check** — code changed but its owning document did not; update it, or say "Docs: no change — <reason>" in the PR:\n${docs
        .map((d) => `- ${d.docs.map((x) => `\`${x}\``).join(' or ')} for ${d.files.length} file(s), e.g. \`${d.files[0]}\``)
        .join('\n')}`
    );
  }
  if (hygiene.length) {
    lines.push('', `**Code hygiene** — remove or link to an issue:\n${hygiene.map((h) => `- ${h}`).join('\n')}`);
  }
  if (errors.length) {
    lines.push('', `**Blocking test changes:**\n${errors.map((e) => `- ${e}`).join('\n')}`);
  }
  const report = lines.join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n');
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `t2=${t2.length ? 'true' : 'false'}\nguard=${guards.length ? 'true' : 'false'}\n`);
  }
  for (const r of removedTests) console.log(`::warning file=${r.file}::Removed test case: ${r.title}`);
  for (const s of assertionSignals) console.log(`::warning::${s}`);
  for (const s of skipsAdded) console.log(`::warning file=${s.file}::Skip added: ${s.reason}`);
  for (const d of docs) console.log(`::warning::Docs to check: ${d.docs.join(' or ')} (${d.files.length} changed file(s))`);
  for (const h of hygiene) console.log(`::warning::${h}`);
  process.exit(errors.length ? 1 : 0);
}
