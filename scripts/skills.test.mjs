// Checks the skills and the plugin marketplace, so a skill that the Claude apps or Claude Code
// would reject can't be merged by accident. Rules: docs/SKILLS.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const ALLOWED_KEYS = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);

const marketplace = JSON.parse(read('.claude-plugin/marketplace.json'));

function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const kv = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    assert.ok(kv, `frontmatter line is not "key: value": ${line}`);
    fields[kv[1]] = kv[2];
  }
  return { fields, body: text.slice(m[0].length) };
}

test('marketplace lists plugins that exist and are named acceptably', () => {
  assert.match(marketplace.name, /^[a-z0-9-]+$/);
  assert.ok(marketplace.owner?.name);
  assert.ok(marketplace.plugins.length > 0);
  for (const p of marketplace.plugins) {
    assert.doesNotMatch(p.name, /^(claude|anthropic|anthropics|cc-plugin)-/, 'reserved plugin name prefix');
    const manifest = JSON.parse(read(path.join(p.source, '.claude-plugin', 'plugin.json')));
    assert.equal(manifest.name, p.name);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    // claude.ai refuses plugins with a top-level bin/ folder.
    assert.equal(fs.existsSync(path.join(ROOT, p.source, 'bin')), false);
  }
});

for (const p of marketplace.plugins) {
  const skillsDir = path.join(ROOT, p.source, 'skills');
  for (const name of fs.readdirSync(skillsDir)) {
    const dir = path.join(skillsDir, name);
    if (!fs.statSync(dir).isDirectory()) continue;

    test(`skill ${name}: portable SKILL.md`, () => {
      const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      const fm = frontmatter(text);
      assert.ok(fm, 'SKILL.md must start with --- frontmatter ---');
      for (const key of Object.keys(fm.fields)) assert.ok(ALLOWED_KEYS.has(key), `key "${key}" is rejected by the Claude apps`);
      assert.equal(fm.fields.name, name, 'name must match the folder name');
      assert.match(name, /^[a-z0-9-]{1,64}$/);
      assert.doesNotMatch(name, /^anthropic-skills|^synced$/);
      const desc = fm.fields.description || '';
      assert.ok(desc.length >= 40 && desc.length <= 200, `description is ${desc.length} characters; keep it 40-200`);
      assert.doesNotMatch(desc, /: |^["'[{>|*&!%@`]/, 'description must be a plain YAML value (no ": ", no leading quote)');
      assert.ok(text.split('\n').length < 500, 'keep SKILL.md under 500 lines');
    });

    test(`skill ${name}: links resolve and nothing private is inside`, () => {
      const files = fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());
      const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      for (const [, link] of text.matchAll(/\]\((?!https?:|#)([^)]+)\)/g)) {
        assert.ok(fs.existsSync(path.join(dir, link)), `broken link: ${link}`);
      }
      for (const f of files) {
        const body = fs.readFileSync(path.join(dir, f), 'utf8');
        assert.doesNotMatch(body, /hub_[A-Za-z0-9_-]{20,}|[a-z0-9-]+\.workers\.dev|Bearer [A-Za-z0-9]/, `${f} looks like it contains a key or a hub address`);
      }
    });
  }
}
