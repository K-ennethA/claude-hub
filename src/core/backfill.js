// Data backfills: one-off jobs that fill new tables or fields from existing records after a
// schema change (for example, turning `companions` names into people and links).
//
// Schema changes stay in migrations (CREATE ... IF NOT EXISTS only). Backfills are separate
// because they read and write data, can be large, and must fit D1's per-request query limit.
// So each backfill runs in small steps, a few per request, after the response is sent, and
// keeps its progress in hub_settings under `backfill:<name>`: a cursor, or "done".
//
// Every step must be idempotent. Two Worker instances can run the same step at the same time,
// and a step can be retried after a failure. Write with putMany/removeMany (one query each),
// and keep a step to roughly 200 records.
import { Store, FOLD_KEY, foldedWords } from './store.js';

/**
 * A backfill: { name, step(ctx, cursor) -> { cursor?, done? } }.
 * ctx is { db, store }. cursor is whatever the previous step returned (undefined at first).
 * Names are permanent: renaming one runs it again on every hub.
 * @type {Array<{name: string, step: (ctx: {db: any, store: Store}, cursor: any) => Promise<{cursor?: any, done?: boolean}>}>}
 */
export async function allBackfills() {
  // Imported when needed, not at the top: domains import parentBackfill from this module, and
  // the registry imports the domains, so a static import would be circular.
  const { DOMAINS } = await import('../registry.js');
  return DOMAINS.flatMap((d) => d.backfills ?? []);
}

/**
 * A backfill that sets `parent` on records of `type` from an existing field (for example a
 * watch's `title_id`), 200 records per step. Needs no cursor: it picks records still missing a
 * parent, so it is safe to run twice.
 */
export function parentBackfill(name, domain, type, field) {
  return {
    name,
    async step({ store }) {
      const recs = await store.list(domain, { type, where: { parent: { exists: false }, [field]: { exists: true } }, limit: 200 });
      await store.putMany(domain, recs.map(({ device, created_at, updated_at, ...r }) => ({ ...r, parent: r[field] })));
      return recs.length < 200 ? { done: true } : {};
    },
  };
}

/**
 * A backfill that stores the folded words for accent-insensitive search (see FOLD_KEY in
 * store.js) on records of `domain` written before put() did, so find() matches "pho" to "Phở".
 * Reads 200 records per step in id order, skipping those that already have them, and rewrites
 * only the ones with such words. Safe to run twice; new writes get them from put() anyway.
 */
export function foldBackfill(name, domain) {
  const PAGE = 200;
  return {
    name,
    async step({ store }, cursor) {
      const where = { [FOLD_KEY]: { exists: false }, ...(cursor ? { id: { gt: cursor } } : {}) };
      const recs = await store.list(domain, { where, order: { by: 'id', desc: false }, limit: PAGE });
      const stale = recs.filter(({ id, type, date, device, created_at, updated_at, ...data }) => foldedWords(JSON.stringify(data)));
      await store.putMany(domain, stale.map(({ device, created_at, updated_at, ...r }) => r));
      return recs.length < PAGE ? { done: true } : { cursor: recs.at(-1).id };
    },
  };
}

const PREFIX = 'backfill:';
const DONE = 'done';

async function states(db) {
  const { results } = await db.prepare("SELECT key, value FROM hub_settings WHERE key LIKE 'backfill:%'").all();
  return new Map(results.map((r) => [r.key.slice(PREFIX.length), r.value]));
}

function save(db, name, value) {
  return db
    .prepare('INSERT INTO hub_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .bind(PREFIX + name, value)
    .run();
}

/**
 * Runs up to `maxSteps` steps of pending backfills, in order. Returns what it did and whether
 * anything is still pending. Errors are reported, not thrown: a failing backfill must never
 * take the hub down, and it is retried on a later request.
 */
export async function runBackfills(db, { backfills, maxSteps = 3, now } = {}) {
  backfills ??= await allBackfills();
  const report = { ran: [], errors: [], pending: false };
  if (!backfills.length) return report;
  const state = await states(db);
  // Backfills derive data from what is there: their writes are not changes to undo, so they are not logged.
  const store = new Store(db, { device: 'backfill', now, log: false });
  let steps = 0;
  for (const b of backfills) {
    let raw = state.get(b.name);
    if (raw === DONE) continue;
    while (steps < maxSteps) {
      steps++;
      try {
        const cursor = raw === undefined ? undefined : JSON.parse(raw);
        const out = (await b.step({ db, store }, cursor)) || {};
        raw = out.done ? DONE : JSON.stringify(out.cursor ?? null);
        await save(db, b.name, raw);
        report.ran.push(b.name);
        if (out.done) break;
      } catch (err) {
        report.errors.push({ name: b.name, error: String(err?.message || err) });
        report.pending = true;
        return report; // later backfills may depend on this one
      }
    }
    if (raw !== DONE) {
      report.pending = true;
      return report;
    }
  }
  return report;
}

// Once all backfills are done in this Worker instance, stop checking.
let allDone = false;

/** For the Worker: run pending backfills in the background. Costs no queries once all are done. */
export function backfillInBackground(env, ctx) {
  if (allDone) return;
  const work = runBackfills(env.DB).then(
    (r) => {
      if (!r.pending) allDone = true;
      for (const e of r.errors) console.error(`backfill ${e.name} failed: ${e.error}`);
    },
    (err) => console.error(`backfills could not run: ${err?.message || err}`)
  );
  if (ctx?.waitUntil) ctx.waitUntil(work);
}
