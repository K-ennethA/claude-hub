import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { search, fold, tokenize } from './search.js';
import { defineTool, runTool, localDate } from './tools.js';
import { handleMessage } from '../mcp.js';

test('store put/get/list/patch/remove', async () => {
  const { store } = testContext();
  const a = await store.put('media', { type: 'title', name: 'Severance', kind: 'tv', genres: ['thriller'] });
  assert.ok(a.id);
  assert.equal(a.name, 'Severance');
  assert.deepEqual(a.genres, ['thriller']);
  await store.put('media', { type: 'watch', title_id: a.id, date: '2026-11-30' });
  await store.put('media', { type: 'watch', title_id: a.id, date: '2026-10-01' });

  assert.equal((await store.list('media')).length, 3);
  assert.equal((await store.list('media', { type: 'watch' })).length, 2);
  assert.equal((await store.list('media', { type: 'watch', since: '2026-11-01' })).length, 1);
  assert.equal((await store.list('media', { type: 'watch', until: '2026-10-01' })).length, 1);

  const p = await store.patch('media', a.id, { rating: 9, kind: null });
  assert.equal(p.rating, 9);
  assert.equal(p.kind, undefined);
  assert.equal(p.created_at, a.created_at);

  assert.equal(await store.remove('media', a.id), true);
  assert.equal(await store.get('media', a.id), null);
  assert.equal(await store.remove('media', a.id), false);
  assert.equal((await store.list('fitness')).length, 0, 'domains are isolated');
});

test('search: text, filters, dates', () => {
  const recs = [
    { id: '1', type: 'title', name: 'The Bear', genres: ['comedy', 'drama'], date: '2026-01-01' },
    { id: '2', type: 'title', name: 'Bear Grylls', genres: ['reality'], date: '2026-02-01' },
    { id: '3', type: 'title', name: 'Dune', genres: ['scifi'], date: '2026-03-01' },
  ];
  assert.deepEqual(search(recs, { query: 'bear' }).map((r) => r.id).sort(), ['1', '2']);
  assert.deepEqual(search(recs, { filters: { genres: 'Drama' } }).map((r) => r.id), ['1']);
  assert.deepEqual(search(recs, { since: '2026-02-01' }).map((r) => r.id), ['3', '2']);
  assert.deepEqual(search(recs, { query: 'zzz' }), []);
});

test('search: accents and case are ignored on both sides', () => {
  assert.equal(fold('Phở Bò Tái'), 'pho bo tai');
  assert.equal(fold('Crème Brûlée'), 'creme brulee');
  assert.equal(fold('Smørrebrød Straße Æble İstanbul'), 'smorrebrod strasse aeble istanbul');
  assert.deepEqual(tokenize('Борщ & 東京ラーメン'), ['борщ', '東京ラーメン'], 'words of any script are kept');
  const recs = [
    { id: '1', name: 'Phở Hòa', date: '2026-01-01' },
    { id: '2', name: 'Pho 79', date: '2026-02-01' },
    { id: '3', name: 'Pokémon Café', date: '2026-03-01' },
  ];
  assert.deepEqual(search(recs, { query: 'pho' }).map((r) => r.id), ['2', '1']);
  assert.deepEqual(search(recs, { query: 'PHỞ HOA' }).map((r) => r.id), ['1', '2']);
  assert.deepEqual(search(recs, { query: 'pokemon cafe' }).map((r) => r.id), ['3']);
});

test('tools: validation and local date', async () => {
  const ctx = testContext({ now: new Date('2026-12-02T05:00:00Z') });
  const t = defineTool({
    name: 'x_echo',
    description: 'echo',
    input: { n: { type: 'integer' }, mode: { type: 'string', enum: ['a', 'b'] } },
    required: ['n'],
    handler: async (args) => args,
  });
  assert.deepEqual(await runTool(t, { n: 2 }, ctx), { n: 2 });
  await assert.rejects(runTool(t, {}, ctx), /missing required/);
  await assert.rejects(runTool(t, { n: 1.5 }, ctx), /integer/);
  await assert.rejects(runTool(t, { n: 1, mode: 'c' }, ctx), /one of/);
  await assert.rejects(runTool(t, { n: 1, extra: true }, ctx), /unknown argument/);
  // 05:00Z on Dec 2 is still Dec 1 in Los Angeles.
  assert.equal(localDate(ctx), '2026-12-01');
});

test('mcp: initialize, list, call, errors', async () => {
  const ctx = testContext();
  const tool = defineTool({ name: 'x_add', description: 'add', input: { a: { type: 'number' } }, required: ['a'], handler: async ({ a }) => ({ sum: a + 1 }) });
  const server = { tools: new Map([[tool.name, tool]]), ctx, instructions: 'hi' };

  const init = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, server);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, server), null);

  const list = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, server);
  assert.equal(list.result.tools[0].name, 'x_add');

  const call = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'x_add', arguments: { a: 1 } } }, server);
  assert.deepEqual(call.result.content, [{ type: 'text', text: '{"sum":2}' }]);
  assert.equal(call.result.structuredContent, undefined, 'sent once, as text');

  const bad = await handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'x_add', arguments: {} } }, server);
  assert.equal(bad.result.isError, true);

  const unknown = await handleMessage({ jsonrpc: '2.0', id: 5, method: 'nope' }, server);
  assert.equal(unknown.error.code, -32601);
});
