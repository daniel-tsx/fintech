// Dependency-free check for locally authored cross-host skills and read-only subagent guards.
import assert from 'node:assert/strict';
import { readFile, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const LOCAL_SKILLS = ['independent-review', 'ship-pr', 'adversarial-attack'];

// Verify every locally authored skill has one real SKILL.md (no symlinks/junctions),
// valid frontmatter, and byte-identical Codex (.agents) and Claude (.claude) copies.
for (const name of LOCAL_SKILLS) {
  const [codex, claude] = await Promise.all(
    ['.agents', '.claude'].map(async (host) => {
      const dir = join(root, host, 'skills', name);
      assert(!(await lstat(dir)).isSymbolicLink(), `Skill directory must be real: ${host}/skills/${name}`);
      const entries = await readdir(dir, { withFileTypes: true });
      assert.deepEqual(
        entries.map((e) => e.name),
        ['SKILL.md'],
        `Unexpected files: ${host}/skills/${name}`
      );
      assert(!entries[0].isSymbolicLink() && entries[0].isFile(), `Skill file must be real: ${host}/skills/${name}/SKILL.md`);
      return (await readFile(join(dir, 'SKILL.md'), 'utf8')).replaceAll('\r\n', '\n');
    })
  );
  assert.equal(codex, claude, `Codex and Claude copies differ: ${name}`);
  assert.match(codex, new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---`), `Bad frontmatter: ${name}`);
}

// Parse YAML frontmatter strictly (no duplicate keys, only allowlisted keys) so hooks,
// permissionMode, mcpServers, background, or maxTurns cannot weaken read-only subagents.
const ALLOWED_AGENT_KEYS = new Set(['name', 'description', 'model', 'effort', 'tools', 'disallowedTools', 'color']);
const ALLOWED_READONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Bash']);

function parseAgentFrontmatter(markdown, label) {
  const normalized = markdown.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
  const front = normalized.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
  assert(front, `${label} agent needs YAML frontmatter`);
  const keys = new Map();
  let listKey = null;
  for (const raw of front.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = line.match(/^\s+-\s+(.+)$/);
    if (item && listKey) {
      keys.get(listKey).push(item[1].replace(/^(['"])(.*)\1$/, '$2'));
      continue;
    }
    if (/^\s/.test(line)) continue;
    const [, key, value] = line.match(/^([\w-]+):\s*(.*)$/) ?? [];
    assert(key, `Unparsed frontmatter line in ${label}: ${raw}`);
    assert(ALLOWED_AGENT_KEYS.has(key), `Unexpected frontmatter key in ${label}: ${key}`);
    assert(!keys.has(key), `Duplicate frontmatter key in ${label}: ${key}`);
    listKey = value === '' ? key : null;
    const flow = value.match(/^\[(.*)\]$/);
    const scalar = value.replace(/^(['"])(.*)\1$/, '$2');
    keys.set(
      key,
      value === '' ? [] : flow ? flow[1].split(',') : scalar.includes(',') ? scalar.split(',') : scalar
    );
  }
  const list = (key) =>
    [keys.get(key) ?? []]
      .flat()
      .map((t) => t.trim().replace(/^(['"])(.*)\1$/, '$2'))
      .filter(Boolean);
  return { keys, list };
}

// 1) independent-reviewer: pinned fresh Opus 5.5 at high effort + strict read-only tools.
const reviewerText = await readFile(join(root, '.claude/agents/independent-reviewer.md'), 'utf8');
const reviewer = parseAgentFrontmatter(reviewerText, 'independent-reviewer');
assert.equal(reviewer.keys.get('name'), 'independent-reviewer');
assert.equal(reviewer.keys.get('model'), 'claude-opus-5-5', 'independent-reviewer must run claude-opus-5-5');
assert.equal(reviewer.keys.get('effort'), 'high', 'independent-reviewer must run at high effort');
assert(reviewer.list('tools').length, 'independent-reviewer must declare a tools allowlist');
for (const tool of reviewer.list('tools')) {
  assert(ALLOWED_READONLY_TOOLS.has(tool), `independent-reviewer tool not allowed: ${tool}`);
}
for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
  assert(reviewer.list('disallowedTools').includes(tool), `independent-reviewer must disallow ${tool}`);
}

// Separate-session command in independent-review skill must carry the same model/effort pin.
for (const dir of ['.agents', '.claude']) {
  const skill = await readFile(join(root, dir, 'skills/independent-review/SKILL.md'), 'utf8');
  for (const flags of skill.match(/claude -p --agent independent-reviewer[^\n]*/g) ?? ['(missing)']) {
    assert(
      flags.includes('--model claude-opus-5-5 --effort high'),
      `${dir} independent-review command must pin --model claude-opus-5-5 --effort high`
    );
  }
}

// 2) adversarial-breaker: strict read-only tools on repository files.
const breakerText = await readFile(join(root, '.claude/agents/adversarial-breaker.md'), 'utf8');
const breaker = parseAgentFrontmatter(breakerText, 'adversarial-breaker');
assert.equal(breaker.keys.get('name'), 'adversarial-breaker');
assert(breaker.list('tools').length, 'adversarial-breaker must declare a tools allowlist');
for (const tool of breaker.list('tools')) {
  assert(ALLOWED_READONLY_TOOLS.has(tool), `adversarial-breaker tool not allowed: ${tool}`);
}
for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
  assert(breaker.list('disallowedTools').includes(tool), `adversarial-breaker must disallow ${tool}`);
}

console.log(
  'local workflow guards: independent-review, ship-pr and adversarial-attack mirrored; independent-reviewer and adversarial-breaker read-only guards verified'
);
