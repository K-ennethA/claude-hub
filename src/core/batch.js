// Reads from many places at once, as one D1 query.
//
// `batchedReads(store)` is a read-only Store whose reads are not sent one by one: every read
// started before the Worker next waits (one turn of the event loop) goes out together in one
// db.batch(), which D1 counts as one query against the per-request limit (and runs in one
// transaction, so the reads agree with each other). Code that awaits one read and then starts
// another makes a second batch, so the number of queries is the number of "waves" of reads, not
// the number of reads.
//
// Used where several independent pieces of code read in parallel (the hub's recap runs every
// domain's `recap` hook at once): each hook reads with the ordinary Store API and stays simple,
// and the whole answer still costs two or three queries. Writes are refused.
import { Store } from './store.js';

const READ_SQL = /^\s*(SELECT|WITH)\b/i;

class BatchedD1 {
  constructor(db) {
    this.db = db;
    this.queue = [];
    this.timer = null;
  }

  prepare(sql) {
    if (!READ_SQL.test(sql)) throw new Error('batchedReads is read-only');
    return new Pending(this, this.db.prepare(sql));
  }

  /** Store reads that batch their own chunks: each statement joins the shared batch. */
  async batch(stmts) {
    return Promise.all(stmts.map((s) => s.all()));
  }

  async exec() {
    throw new Error('batchedReads is read-only');
  }

  enqueue(stmt) {
    return new Promise((resolve, reject) => {
      this.queue.push({ stmt, resolve, reject });
      // A macrotask, so reads started in any chain of promises that is ready now join this batch.
      this.timer ??= setTimeout(() => this.flush(), 0);
    });
  }

  async flush() {
    const queue = this.queue;
    this.queue = [];
    this.timer = null;
    try {
      const results = queue.length === 1 ? [await queue[0].stmt.all()] : await this.db.batch(queue.map((q) => q.stmt));
      queue.forEach((q, i) => q.resolve({ results: results[i].results ?? [] }));
    } catch (err) {
      for (const q of queue) q.reject(err);
    }
  }
}

/** A statement whose result comes from the next batch. */
class Pending {
  constructor(d1, stmt) {
    this.d1 = d1;
    this.stmt = stmt;
  }

  bind(...args) {
    return new Pending(this.d1, this.stmt.bind(...args));
  }

  all() {
    return this.d1.enqueue(this.stmt);
  }

  async first(col) {
    const [row] = (await this.all()).results;
    if (!row) return null;
    return col ? row[col] : row;
  }

  async run() {
    throw new Error('batchedReads is read-only');
  }
}

/** A read-only Store over the same database whose reads are sent in batches (see above). */
export function batchedReads(store) {
  return new Store(new BatchedD1(store.db), { device: store.device, actor: store.actor, now: store.now, log: false });
}
