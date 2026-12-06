// /books/import and /media/import: bring a library over from Goodreads, StoryGraph or Letterboxd
// by uploading the CSV they export.
//
// A Worker gets 10 ms of CPU and 50 queries per request, so a file of thousands of rows is
// imported in pieces of ROWS_PER_REQUEST rows: each POST carries the file and an `offset` (where
// the last piece stopped, see src/core/csv.js), imports one piece in one write, and answers with
// the next offset and running totals. With JavaScript the page posts the pieces one after another
// by itself and shows progress; without it, the owner picks the file again and presses Continue.
// Importing a piece twice changes nothing (see the domains' import.js), so a retry is always safe.
import { esc } from '../html.js';
import { hidden, text } from './shell.js';
import { ToolError } from '../core/tools.js';
import { readCsv } from '../core/csv.js';
import { importBooks, booksSource, BOOK_SOURCES } from '../domains/books/import.js';
import { importTitles, mediaSource } from '../domains/media/import.js';

export const ROWS_PER_REQUEST = 100;
const MAX_BYTES = 10 * 1024 * 1024;
const COUNTS = ['rows', 'added', 'updated', 'unchanged', 'watches', 'skipped'];

async function fileText(form) {
  const f = form.get('file');
  if (!f || typeof f === 'string' || !f.size) throw new ToolError('Pick the CSV file to import.');
  if (f.size > MAX_BYTES) throw new ToolError('That file is over 10 MB: is it the CSV export?');
  return { text: await f.text(), name: String(f.name || '') };
}

function totalsFrom(form) {
  return Object.fromEntries(COUNTS.map((k) => [k, Math.max(0, Number(text(form, `t_${k}`)) || 0)]));
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function describe(t, noun) {
  const parts = [
    t.added && `${t.added.toLocaleString('en-US')} added`,
    t.updated && `${t.updated.toLocaleString('en-US')} updated`,
    t.unchanged && `${t.unchanged.toLocaleString('en-US')} already up to date`,
    t.watches && `${plural(t.watches, 'watch', 'watches')} logged`,
    t.skipped && `${t.skipped.toLocaleString('en-US')} skipped (no title)`,
  ].filter(Boolean);
  return `${plural(t.rows, noun)}${parts.length ? `: ${parts.join(', ')}` : ''}.`;
}

// Posts the pieces one after another, reading the next offset and totals from each answer.
const AUTO_SCRIPT = `<script>
(() => {
  const form = document.getElementById('import-form');
  if (!form || !window.fetch || !window.DOMParser) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const status = document.getElementById('import-status');
    const button = form.querySelector('button');
    button.disabled = true;
    let data = new FormData(form);
    for (;;) {
      status.textContent = 'Importing…';
      let res, doc;
      try {
        res = await fetch(location.pathname, { method: 'POST', body: data });
        doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      } catch {
        status.textContent = 'The connection dropped. Press Import again to carry on: nothing is imported twice.';
        button.disabled = false;
        return;
      }
      const p = doc.getElementById('import-progress');
      if (!res.ok || !p || p.dataset.done === '1') {
        document.querySelector('main').replaceWith(doc.querySelector('main'));
        return;
      }
      status.textContent = p.textContent.trim();
      const next = new FormData(form);
      for (const [k, v] of new URLSearchParams(p.dataset.state)) next.set(k, v);
      data = next;
    }
  });
})();
</script>`;

/** The answer after a piece: progress, and the form for the next piece (also without JavaScript). */
function progress({ done, next, totals, size, position, noun, fields, back }) {
  const state = new URLSearchParams({ offset: String(next ?? 0), ...Object.fromEntries(COUNTS.map((k) => [`t_${k}`, String(totals[k])])), ...fields });
  const pct = size ? Math.min(100, Math.round((100 * position) / size)) : 100;
  if (done) {
    return `<div id="import-progress" data-done="1"><p><b>Import finished.</b> ${esc(describe(totals, noun))} <a href="${esc(back.href)}">${esc(back.label)}</a></p></div>`;
  }
  return `<div id="import-progress" data-done="0" data-state="${esc(state.toString())}"><p>${esc(`${pct}% through the file. So far ${describe(totals, noun)}`)}</p>
<form method="post" enctype="multipart/form-data">${hidden({ action: 'import', ...Object.fromEntries(state) })}
<label for="import-more">Pick the same file again to import the next part</label> <input id="import-more" type="file" name="file" accept=".csv,text/csv" required> <button class="primary">Continue</button></form></div>`;
}

function uploadForm({ extra = '' }) {
  return `<section class="card"><form method="post" enctype="multipart/form-data" id="import-form">${hidden({ action: 'import', offset: 0 })}
<p><label for="import-file">CSV file</label><br><input id="import-file" type="file" name="file" accept=".csv,text/csv" required></p>
${extra}<p><button class="primary">Import</button> <span id="import-status" class="muted" role="status"></span></p></form></section>
${AUTO_SCRIPT}`;
}

/**
 * Reads the next piece of the uploaded file and imports it with `run(rows, columns, name)`.
 * Returns { flash } with the progress (and the next piece's form).
 */
async function importPiece(form, run, { noun, back, fields = {} }) {
  const { text: csv, name } = await fileText(form);
  const offset = Math.max(0, Number(text(form, 'offset')) || 0);
  let piece;
  try {
    piece = readCsv(csv, { offset, maxRows: ROWS_PER_REQUEST });
  } catch (err) {
    throw new ToolError(err.message);
  }
  const counts = await run(piece.rows, piece.columns, name);
  const totals = totalsFrom(form);
  for (const k of COUNTS) totals[k] += counts[k] || 0;
  return { flash: progress({ ...piece, totals, noun, back, fields }) };
}

export const booksImport = {
  title: 'Import books',
  nav: '/books',
  render() {
    return `<h1>Import books</h1>
<p class="lede">Bring your library over from Goodreads or StoryGraph. Books already here are matched (by ISBN, or title and author) and filled in, never duplicated, so it is safe to import again later. <a href="/books">Back to Books</a></p>
<section class="card"><h2>Get the file</h2><ul>
<li><b>Goodreads</b>: My Books, then <i>Import and export</i>, then <i>Export Library</i>. Shelves become genres or tags; a shelf like <i>dnf</i> or <i>abandoned</i> marks the book dropped.</li>
<li><b>StoryGraph</b>: your profile, <i>Manage Account</i>, then <i>Export StoryGraph Library</i>. Quarter stars are kept (4.25 stars is 8.5/10).</li>
</ul><p class="muted">Star ratings become 0-10 (4 stars is 8). Large files are imported ${ROWS_PER_REQUEST} books at a time.</p></section>
${uploadForm({})}`;
  },
  actions: {
    async import(form, ctx) {
      return importPiece(form, (rows, columns) => {
        const source = booksSource(columns);
        if (!source) throw new ToolError(`This doesn't look like a ${Object.values(BOOK_SOURCES).join(' or ')} export (no Title and shelf or read status columns).`);
        return importBooks(ctx, rows, source);
      }, { noun: 'book', back: { href: '/books', label: 'See your books' } });
    },
  },
};

export const mediaImport = {
  title: 'Import movies',
  nav: '/media',
  render() {
    return `<h1>Import movies</h1>
<p class="lede">Bring your films over from Letterboxd. Titles already here are matched (by TMDB id, or name and year) and filled in, never duplicated, so it is safe to import again later. <a href="/media">Back to Shows &amp; movies</a></p>
<section class="card"><h2>Get the files</h2>
<p>On Letterboxd: <i>Settings</i>, <i>Data</i>, then <i>Export your data</i>. Unzip it and import the files you want, one at a time, in any order:</p><ul>
<li><b>diary.csv</b>: every logged watch, with its date, rewatches, tags and rating.</li>
<li><b>ratings.csv</b> and <b>watched.csv</b>: films you have seen (and your star ratings, doubled to 0-10).</li>
<li><b>watchlist.csv</b>: your watchlist.</li></ul>
<p class="muted">Files in Letterboxd's import format (Title, Year, tmdbID...) work too. Large files are imported ${ROWS_PER_REQUEST} rows at a time.</p></section>
${uploadForm({ extra: `<p><label for="import-as">This file is</label><br><select id="import-as" name="as"><option value="">Films I've seen (or tell from the file name)</option><option value="watchlist">My watchlist</option></select></p>` })}`;
  },
  actions: {
    async import(form, ctx) {
      const as = text(form, 'as') === 'watchlist' ? 'watchlist' : undefined;
      return importPiece(form, (rows, columns, filename) => {
        const kind = mediaSource(columns, { filename, as });
        if (!kind) throw new ToolError("This doesn't look like a Letterboxd export (no Name and Letterboxd URI, or Title and tmdbID columns).");
        return importTitles(ctx, rows, kind.file);
      }, { noun: 'row', back: { href: '/media', label: 'See your shows and movies' }, fields: as ? { as } : {} });
    },
  },
};
