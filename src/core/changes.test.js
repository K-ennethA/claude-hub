import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { Store } from './store.js';
import { runTool } from './tools.js';
import { TOOLS } from '../registry.js';
import { recentChanges, lastChange, changeRows, describeChanges, undoChange, pruneChanges, changesSince, KEEP_DAYS } from './changes.js';
import { createGrant, revokeGrants, openGrant, sameHash, hashToken, listGrants } from './grants.js';

const log = (ctx) => ctx.store.db.db.prepare('SELECT tx, actor, tool, op, domain, id, before, after, undo FROM changes ORDER BY seq').all();
const state = (ctx) => ({
  records: ctx.store.db.db.prepare('SELECT domain, id, type, date, data FROM records ORDER BY domain, id').all(),
  links: ctx.store.db.db.prepare('SELECT * FROM links ORDER BY from_id, rel, to_id').all(),
});
const minutes = (ctx, n) => ctx.setNow(new Date(ctx.now().getTime() + n * 60_000));

test('every write is logged in its own batch, with what was there before', async () => {
  const ctx = testContext();
  const s = ctx.store.forCall('food_log_visit');
  const q0 = ctx.queries();
  await s.commit({
    put: { food: [{ id: 'pl_a', type: 'place', name: 'Taqueria' }, { id: 'vi_1', type: 'visit', date: '2026-12-01', place_id: 'pl_a' }], people: [{ id: 'pe_sam', type: 'person', name: 'Sam' }] },
    link: [{ from: ['food', 'vi_1'], rel: 'with', to: ['people', 'pe_sam'] }],
  });
  assert.equal(ctx.queries() - q0, 1, 'logging adds no query');
  let rows = log(ctx);
  assert.deepEqual(rows.map((r) => [r.op, r.domain, r.id]), [['put', 'food', 'pl_a'], ['put', 'food', 'vi_1'], ['put', 'people', 'pe_sam'], ['link', 'food', 'vi_1']]);
  assert.ok(rows.every((r) => r.tx === s.tx && r.actor === 'test' && r.tool === 'food_log_visit'));
  assert.ok(rows.every((r) => r.before === null), 'all new');
  assert.equal(JSON.parse(rows[3].after).ti, 'pe_sam');

  // An edit keeps the old state; a link that changes nothing is not logged.
  const e = ctx.store.forCall('food_update');
  await e.put('food', { id: 'pl_a', type: 'place', name: 'Taqueria El Rey' });
  await e.link([{ from: ['food', 'vi_1'], rel: 'with', to: ['people', 'pe_sam'] }]);
  rows = log(ctx).filter((r) => r.tx === e.tx);
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].before).data.name, 'Taqueria');

  // A delete keeps the record and its links.
  const d = ctx.store.forCall('food_remove');
  await d.removeMany('food', ['vi_1']);
  const [rm] = log(ctx).filter((r) => r.tx === d.tx);
  assert.equal(rm.op, 'remove');
  assert.equal(JSON.parse(rm.before).links.length, 1);
  await d.removeMany('food', ['vi_nope']);
  assert.equal(log(ctx).filter((r) => r.tx === d.tx).length, 1, 'deleting nothing logs nothing');

  // Writes that are not anyone's change (backfills, last-opened stamps) are not logged.
  const before = log(ctx).length;
  await new Store(ctx.store.db, { log: false }).put('food', { id: 'pl_b', type: 'place', name: 'Quiet' });
  assert.equal(log(ctx).length, before);
});

test('undo puts back new, edited and deleted records with their links, and can be redone', async () => {
  const ctx = testContext();
  const call = (name, args) => runTool(TOOLS.get(name), args, ctx);
  await call('food_add_place', { name: 'Taqueria', cuisine: ['mexican'] });
  minutes(ctx, 1);
  await call('food_log_visit', { place: 'Taqueria', with: ['Sam', 'Zoe'], rating: 8, dishes: [{ name: 'al pastor', rating: 9 }] });
  const afterVisit = state(ctx);
  minutes(ctx, 1);
  const [logged] = await ctx.store.list('food', { type: 'visit', all: true });
  await call('food_update', { id: logged.id, rating: 6 });
  minutes(ctx, 1);
  const place = (await ctx.store.list('food', { type: 'place', all: true }))[0];
  await call('food_remove', { id: place.id, cascade: true });
  assert.equal((await ctx.store.list('food', { all: true })).length, 0);

  // Undo the delete: the place, its visit and dish, and the visit's people links are back.
  minutes(ctx, 1);
  const q0 = ctx.queries();
  const r0 = ctx.rows();
  const undoDelete = await call('hub_changes', { undo: 'last' });
  assert.ok(ctx.queries() - q0 <= 7, `${ctx.queries() - q0} queries`);
  assert.ok(ctx.rows() - r0 <= 12, 'undo returns no rows of the change itself');
  assert.match(undoDelete.undone, /food_remove: removed place "Taqueria"/);
  const redo = /Undone as change (\S+):/.exec(undoDelete.note)[1];
  const visit = (await ctx.store.list('food', { type: 'visit', all: true }))[0];
  assert.equal(visit.rating, 6);
  assert.equal((await ctx.store.related('food', visit.id, { rel: 'with' })).length, 2);

  // Then the edit, then the visit: newest first, each as it was before.
  minutes(ctx, 1);
  await call('hub_changes', { undo: 'last' });
  assert.equal((await ctx.store.get('food', visit.id)).rating, 8);
  minutes(ctx, 1);
  await call('hub_changes', { undo: 'last' });
  assert.equal((await ctx.store.list('food', { type: 'visit', all: true })).length, 0);
  assert.equal((await ctx.store.list('food', { type: 'place', all: true })).length, 1, 'the place stays: it came before');

  // The undos are changes too: redo the visit, and the hub is as it was after it.
  minutes(ctx, 1);
  const list = await call('hub_changes', { by: 'owner', limit: 10 });
  const undoVisit = list.changes[0].split(' ')[0];
  assert.match(list.changes[0], /\[undid /);
  await call('hub_changes', { undo: undoVisit });
  const now = state(ctx);
  assert.deepEqual(now.records.map((r) => [r.id, r.data]), afterVisit.records.map((r) => [r.id, r.data]));
  assert.deepEqual(now.links.map((l) => [l.from_id, l.rel, l.to_id]), afterVisit.links.map((l) => [l.from_id, l.rel, l.to_id]));

  // An undo is refused, like any change, once later changes touched what it put back.
  await assert.rejects(call('hub_changes', { undo: redo }), /could not|later|changed since/i);
});

test('undo is refused when a record changed since, or the change was undone, or it revoked a link', async () => {
  const ctx = testContext();
  const call = (name, args) => runTool(TOOLS.get(name), args, ctx);
  await call('media_add_title', { title: 'Dune', kind: 'movie' });
  const add = await lastChange(ctx.store.db);
  minutes(ctx, 1);
  await call('media_update_title', { title: 'Dune', status: 'finished', rating: 9 });
  await assert.rejects(undoChange(ctx.store.forCall('undo'), add), /"Dune" \(by change \S+\) changed since/);
  const edit = await lastChange(ctx.store.db);
  await undoChange(ctx.store.forCall('undo'), edit);
  await assert.rejects(undoChange(ctx.store.forCall('undo'), edit), /already undone/);
  await undoChange(ctx.store.forCall('undo'), add);
  assert.equal((await ctx.store.list('media', { all: true })).length, 0);
  await assert.rejects(undoChange(ctx.store.forCall('undo'), 'c_nothing_here'), /No change/);
  await assert.rejects(undoChange(ctx.store.forCall('undo'), 'DROP TABLE'), /not a change id/);

  const { grant } = await createGrant({ ...ctx, store: ctx.store.forCall('hub_lists') }, { name: 'Mom', scope: 'watchlist' });
  const s = ctx.store.forCall('hub_lists');
  await revokeGrants({ ...ctx, store: s }, [grant.id]);
  await assert.rejects(undoChange(ctx.store.forCall('undo'), s.tx), /stays revoked/);

  // Older than the log keeps whole.
  ctx.setNow(new Date(ctx.now().getTime() + KEEP_DAYS * 86400_000));
  await assert.rejects(undoChange(ctx.store.forCall('undo'), s.tx), /stays revoked|too old/);
});

test('history: whose changes, newest first, described in a line', async () => {
  const ctx = testContext();
  const call = (name, args) => runTool(TOOLS.get(name), args, ctx);
  const { grant } = await createGrant(ctx, { name: 'Mom', scope: 'kitchen', canEdit: true });
  await call('kitchen_groceries', { add: ['milk', 'eggs', 'bread'] });
  const guest = { ...ctx, store: new Store(ctx.store.db, { device: 'share', actor: `grant:${grant.id}`, now: ctx.now }) };
  await runTool(TOOLS.get('kitchen_groceries'), { check: ['milk'] }, guest);
  assert.equal(await changesSince(ctx.store.db, `grant:${grant.id}`, '2000-01-01'), 1);

  const all = await recentChanges(ctx.store.db, {});
  assert.equal(all.length, 3, 'the link, the groceries, the tick');
  const theirs = await recentChanges(ctx.store.db, { actors: [`grant:${grant.id}`] });
  assert.equal(theirs.length, 1);
  const [line] = describeChanges(theirs, await changeRows(ctx.store.db, [theirs[0].tx]), { grants: new Map([[grant.id, grant]]), timeZone: 'America/Los_Angeles' });
  assert.equal(line.by, 'Mom (share link)');
  assert.equal(line.when, '2026-12-01 10:00');
  assert.deepEqual(line.what, ['grocery "milk": checked']);
  const owner = await call('hub_changes', { by: 'owner' });
  assert.equal(owner.changes.length, 2);
  assert.match(owner.changes[0], /kitchen_groceries: added grocery "\w+" \(\+2 more groceries\)/);
  assert.equal((await call('hub_changes', { by: 'Mom' })).changes.length, 1);
  await assert.rejects(call('hub_changes', { by: 'Nobody' }), /No share link for "Nobody". Links: Mom/);
  await revokeGrants(ctx, [grant.id]);
  assert.match((await call('hub_changes', { by: `grant:${grant.id}` })).changes[0], /a revoked share link/);
});

test('the log is pruned by age and size, oldest first', async () => {
  const ctx = testContext();
  const db = ctx.store.db;
  const ins = db.db.prepare("INSERT INTO changes (tx, at, actor, op, domain, id) VALUES (?, ?, 'claude', 'put', 'food', 'x')");
  for (let i = 0; i < 50; i++) ins.run(`c_old_${i}`, '2026-01-01T00:00:00.000Z');
  for (let i = 0; i < 50; i++) ins.run(`c_new_${i}`, '2026-11-30T00:00:00.000Z');
  assert.equal(await pruneChanges(db, { now: ctx.now() }), 50);
  assert.equal(await pruneChanges(db, { now: ctx.now(), rows: 20 }), 30);
  const left = db.db.prepare('SELECT tx FROM changes ORDER BY seq').all().map((r) => r.tx);
  assert.deepEqual(left, Array.from({ length: 20 }, (_, i) => `c_new_${i + 30}`));
});

test('share tokens: only a hash is kept, compared in constant time, and links open only while they exist', async () => {
  const ctx = testContext();
  const { grant, token } = await createGrant(ctx, { name: 'Sam', scope: 'reading' });
  assert.match(token, /^[\w-]{32}$/);
  assert.ok(!JSON.stringify(await listGrants(ctx.store)).includes(token));
  assert.equal(grant.hash, await hashToken(token));
  assert.ok(sameHash(grant.hash, await hashToken(token)));
  const flip = (s) => `${s.slice(0, -1)}${s.endsWith('a') ? 'b' : 'a'}`;
  assert.ok(!sameHash(grant.hash, flip(grant.hash)));
  assert.ok(!sameHash(grant.hash, grant.hash.slice(0, 63)));
  assert.ok(!sameHash(grant.hash, undefined));
  assert.equal((await openGrant(ctx, token)).id, grant.id);
  assert.equal(await openGrant(ctx, flip(token)), null);
  assert.equal(await openGrant(ctx, 'short'), null);
  assert.ok((await listGrants(ctx.store))[0].last_used, 'opening notes when');
  assert.equal(log(ctx).filter((r) => r.domain === 'shares' && r.op === 'put').length, 1, '...without logging it as a change');
  await assert.rejects(createGrant(ctx, { name: 'X', scope: 'list' }), /needs the list/);
  await assert.rejects(createGrant(ctx, { name: ' ', scope: 'kitchen' }), /who the link is for/);
  await revokeGrants(ctx, [grant.id]);
  assert.equal(await openGrant(ctx, token), null);
});

test('undo of a delete puts back the outside ids that went with the record, and redo takes them again', async () => {
  const ctx = testContext();
  const call = (name, args) => runTool(TOOLS.get(name), args, ctx);
  const undoId = (r) => r.note.match(/change (\S+):/)[1];
  const { book } = await call('books_add', { title: 'Dune', author: 'Frank Herbert', isbn: '9780441172719' });
  const ids = () => ctx.store.db.db.prepare("SELECT source, ext_id FROM external_ids WHERE domain = 'books'").all().map((r) => ({ ...r }));
  assert.equal(ids().length, 1);
  minutes(ctx, 1);
  await call('books_remove', { book: book.id });
  assert.equal(ids().length, 0, 'deleted with the book');
  minutes(ctx, 1);
  const undone = await call('hub_changes', { undo: 'last' });
  assert.deepEqual(ids(), [{ source: 'isbn', ext_id: '9780441172719' }]);
  minutes(ctx, 1);
  const redone = await call('hub_changes', { undo: undoId(undone) });
  assert.equal(ids().length, 0, 'redo deletes the book again, with its ids');
  minutes(ctx, 1);
  await call('hub_changes', { undo: undoId(redone) });
  assert.equal(ids().length, 1, 'and undoing that keeps them, since the undo logged them');
  const again = await call('books_add', { title: 'Dune (paperback)', isbn: '978-0-441-17271-9' });
  assert.equal(again.action, 'updated');
  assert.equal(again.book.id, book.id, 'the ISBN still finds the book');
});

test('undoing a meal keeps food memory right: its foods stop counting it, and a redo counts it again', async () => {
  const ctx = testContext();
  const call = (name, args) => runTool(TOOLS.get(name), args, ctx);
  const stats = async () => Object.fromEntries([...(await ctx.store.listFoodStats({ limit: 50 }))].map((s) => [s.food_id, s.times]));
  await call('fitness_log_meal', { meal: 'breakfast', items: [{ name: 'egg', quantity: '2' }, { name: 'toast', quantity: '1 slice', calories: 80, estimated: true }] });
  minutes(ctx, 1);
  await call('fitness_log_meal', { meal: 'lunch', items: [{ name: 'egg', quantity: '3' }, { name: 'avocado', quantity: '1', calories: 240, estimated: true }] });
  const before = await stats();
  assert.equal(before.fd_egg, 2);
  assert.equal(before.fd_avocado, 1);
  minutes(ctx, 1);
  const undone = await call('hub_changes', { undo: 'last' });
  let now = await stats();
  assert.equal(now.fd_egg, 1, 'the lunch no longer counts for eggs');
  assert.equal(now.fd_avocado, undefined, 'a food only that meal had is gone');
  assert.equal(now.fd_toast, 1);
  minutes(ctx, 1);
  await call('hub_changes', { undo: undone.note.match(/change (\S+):/)[1] });
  now = await stats();
  assert.equal(now.fd_egg, 2);
  assert.equal(now.fd_avocado, 1);
});

test('a meal logged at a restaurant is one change with its visit, undone together', async () => {
  const ctx = testContext();
  const call = (name, args) => runTool(TOOLS.get(name), args, ctx);
  await call('fitness_log_meal', { meal: 'dinner', place: 'Taqueria', new_place: true, items: [{ name: 'al pastor tacos', quantity: '3', calories: 600, estimated: true }] });
  const txs = new Set(log(ctx).map((r) => r.tx));
  assert.equal(txs.size, 1);
  assert.ok(log(ctx).every((r) => r.tool === 'fitness_log_meal'));
  assert.ok(log(ctx).some((r) => r.domain === 'food' && r.op === 'put'), 'the visit is in the same change');
  minutes(ctx, 1);
  await call('hub_changes', { undo: 'last' });
  const left = ctx.store.db.db.prepare("SELECT domain, type FROM records WHERE type IN ('meal', 'visit', 'place')").all();
  assert.deepEqual(left, []);
  assert.deepEqual(await ctx.store.listFoodStats({ limit: 50 }), []);
});

test('an undone change still names what it added by type, not by area', async () => {
  const ctx = testContext();
  const call = (name, args) => runTool(TOOLS.get(name), args, ctx);
  await call('fitness_log_weight', { weight: 180, measurements: { waist: 33 } });
  const { undone } = await call('hub_changes', { undo: 'last' });
  assert.match(undone, /added weight "180"/);
  assert.doesNotMatch(undone, /fitnesses/);
  const { changes } = await call('hub_changes', {});
  assert.ok(changes.some((c) => /added measurement/.test(c)), changes.join('\n'));
});
