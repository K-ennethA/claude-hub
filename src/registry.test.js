import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, serverInstructions } from './registry.js';

test('server instructions carry the skill essentials and stay short', () => {
  const text = serverInstructions();
  // Sent on every connection, so it has to stay compact.
  assert.ok(text.length < 4000, `instructions are ${text.length} characters; keep them under 4000`);
  for (const phrase of ['0-10', 'estimated', 'null', 'Weekly review', 'at most 3', 'private']) {
    assert.ok(text.includes(phrase), `instructions should mention "${phrase}"`);
  }
  // Every tool the instructions name must exist.
  for (const [name] of text.matchAll(/\b(?:fitness|media|books|food|places|kitchen|sessions|hub)_[a-z_]+\b/g)) {
    assert.ok(TOOLS.has(name), `instructions mention ${name}, which is not a tool`);
  }
});
