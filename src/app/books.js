// /books: a reading list, what you're reading with page progress, and finished books with ratings.
// /books/intake: tick popular books you've read or want to read, to seed the library in one go.
import { esc } from '../html.js';
import { call, text, int, num, ratingSelect, hidden, fmtDay, meta, act, sectionHead, emptyState } from './shell.js';
import { fieldKey, chips, rating, pickRow, haveNote, intakePage, summary } from './intake.js';
import { POPULAR_BOOKS } from '../domains/books/popular.js';
import { addBooks, loadLibrary, bookIndex, matchBook, titleKey, READ_BEFORE_HUB } from '../domains/books/index.js';

function addForm(open) {
  return `<section class="card" id="add"><details class="more"${open ? ' open' : ''}><summary>Add a book</summary>
<form method="post" class="grid">
  ${hidden({ action: 'add' })}
  <div class="wide"><label for="b-title">Title</label><input id="b-title" name="title" required maxlength="200" placeholder="e.g. Piranesi" autocomplete="off"></div>
  <div><label for="b-author">Author</label><input id="b-author" name="author" maxlength="120"></div>
  <div><label for="b-status">List</label><select id="b-status" name="status">
    <option value="to_read">Want to read</option><option value="reading">Reading</option><option value="finished">Finished</option></select></div>
  <div><label for="b-pages">Pages</label><input id="b-pages" name="pages" type="number" min="1" max="20000" inputmode="numeric"></div>
  <div><label for="b-format">Format</label><select id="b-format" name="format"><option value="">Any</option><option value="print">Print</option><option value="ebook">Ebook</option><option value="audio">Audiobook</option></select></div>
  <div><label for="b-rating">Rating (if finished)</label>${ratingSelect('rating', undefined, 'No rating').replace('<select class="small"', '<select id="b-rating"')}</div>
  <div class="wide"><button class="primary">Add</button></div>
</form>
<p class="muted">Tip: ask Claude to <q>fill in authors, page counts and genres for my books</q> so progress and recommendations work better.</p>
</details>
<p><a class="btn" href="/books/intake">Quick add from popular books</a> <a class="btn" href="/books/import">Import from Goodreads or StoryGraph</a></p></section>`;
}

function readingRow(b, edit = '') {
  const progress = b.percent !== undefined
    ? `<div class="progress"><div class="bar" aria-hidden="true"><span style="width:${b.percent}%"></span></div><span class="pct" aria-hidden="true">${esc(b.percent)}%</span></div>`
    : '';
  return `<li><div class="what" style="flex-basis:100%"><b>${esc(b.title)}</b><div class="meta">${meta(b.author, b.format === 'audio' ? 'audiobook' : b.format, b.started_date && `since ${fmtDay(b.started_date)}`)}</div>
${progress}<div class="meta">${esc(b.progress || (b.pages ? `${b.pages} pages` : 'No page count yet'))}</div></div>
<div class="acts">
  <form class="inline" method="post">${hidden({ action: 'page', id: b.id })}<label class="sr" for="pg-${esc(b.id)}">Page you're on in ${esc(b.title)}</label><input class="num" id="pg-${esc(b.id)}" name="page" type="number" min="0" max="20000" value="${esc(b.page ?? '')}" placeholder="page" inputmode="numeric"><button class="primary">Update page</button></form>
  <form class="inline" method="post">${hidden({ action: 'finish', id: b.id })}${ratingSelect('rating', undefined, 'Rate', `Rate ${b.title}`)}<button>Finished</button></form>
  ${act('drop', { id: b.id }, 'Stop', { cls: 'ghost', label: `Stop reading ${b.title}`, confirm: `Stop reading ${b.title}? It stays in your history as dropped.` })}
</div>${edit}</li>`;
}

function toReadRow(b, edit = '') {
  return `<li><div class="what">${b.priority === 'high' ? '<span class="tag">High priority</span>' : ''}<b>${esc(b.title)}</b><div class="meta">${meta(b.author, b.pages && `${b.pages} pages`, (b.genres || []).slice(0, 3).join(', '), b.recommended_by && `from ${b.recommended_by}`)}</div></div>
<div class="acts">${act('start', { id: b.id }, 'Start reading', { label: `Start reading ${b.title}` })}${act('remove', { id: b.id }, 'Remove', { cls: 'ghost', label: `Remove ${b.title}`, confirm: `Remove ${b.title} from your list?` })}</div>${edit}</li>`;
}

function finishedRow(b, edit = '') {
  return `<li><div class="what"><b>${esc(b.title)}</b><div class="meta">${meta(b.author, b.finished_date && `finished ${fmtDay(b.finished_date)}`, b.pages && `${b.pages} pages`)}</div></div>
<div class="acts"><form class="inline" method="post">${hidden({ action: 'rate', id: b.id })}${ratingSelect('rating', b.rating, 'Rate', `Rate ${b.title}`)}<button>Save</button></form></div>${edit}</li>`;
}

// The fields the edit form shows, read once for every book on the page.
const EDIT_FIELDS = ['title', 'author', 'pages', 'status', 'rating', 'genres', 'notes', 'started_date', 'finished_date'];
const STATUS_LABELS = [['to_read', 'Want to read'], ['reading', 'Reading'], ['finished', 'Finished'], ['dropped', 'Stopped (did not finish)']];
const SECTION_OF = { to_read: 'to-read', reading: 'reading', finished: 'finished' };

/** Edit and delete for one book, folded away under its row. `b` is the stored book. */
function bookEdit(b) {
  const id = (f) => `be-${f}-${esc(b.id)}`;
  const dates = meta(b.started_date && `started ${fmtDay(b.started_date)}`, b.finished_date && `finished ${fmtDay(b.finished_date)}`);
  return `<details class="more" style="width:100%"><summary>Edit or delete<span class="sr"> ${esc(b.title)}</span></summary>
<form method="post" class="grid">${hidden({ action: 'edit', id: b.id })}
  <div class="wide"><label for="${id('title')}">Title</label><input id="${id('title')}" name="title" value="${esc(b.title)}" required maxlength="200"></div>
  <div><label for="${id('author')}">Author</label><input id="${id('author')}" name="author" value="${esc(b.author ?? '')}" maxlength="120"></div>
  <div><label for="${id('pages')}">Pages</label><input id="${id('pages')}" name="pages" type="number" min="1" max="20000" inputmode="numeric" value="${esc(b.pages ?? '')}"></div>
  <div><label for="${id('status')}">List</label><select id="${id('status')}" name="status">${STATUS_LABELS.map(([v, l]) => `<option value="${v}"${b.status === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
  <div><label for="${id('rating')}">Rating</label>${ratingSelect('rating', b.rating, 'No rating', 'Rating').replace('<select ', `<select id="${id('rating')}" `)}</div>
  <div class="wide"><label for="${id('genres')}">Genres, separated by commas</label><input id="${id('genres')}" name="genres" value="${esc((b.genres || []).join(', '))}" maxlength="200"></div>
  <div class="wide"><label for="${id('notes')}">Notes</label><textarea id="${id('notes')}" name="notes">${esc(b.notes ?? '')}</textarea></div>
  ${dates ? `<p class="wide muted">${dates}. Ask Claude to change a date.</p>` : ''}
  <div class="wide"><button class="primary">Save changes</button></div>
</form>
${act('delete', { id: b.id, from: b.status }, 'Delete book', { cls: 'ghost', label: `Delete ${b.title}`, confirm: `Delete ${b.title}? You can get it back by asking Claude to "undo that".` })}
</details>`;
}

/** Comma-separated text as a list ("" -> [], so a cleared field clears). */
const listOf = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
/** Form text with Windows line ends made plain, "" when empty. */
const plain = (form, name) => (text(form, name) ?? '').replace(/\r\n?/g, '\n');
const sameList = (a = [], b = []) => a.join('\n') === b.join('\n');

// ---------------------------------------------------------------- /books/intake

const bookKey = (p) => fieldKey(titleKey(p.title));
const LIBRARY_FIELDS = ['title', 'author', 'status', 'rating', 'finished_date', 'date_estimated', 'tags'];

function haveText(b) {
  if (b.status === 'to_read') return 'On your reading list';
  if (b.status === 'reading') return 'Reading now';
  if (b.status === 'dropped') return 'Dropped';
  if (b.finished_date) return `Finished ${b.date_estimated ? 'around ' : ''}${fmtDay(b.finished_date)}`;
  return (b.tags || []).includes(READ_BEFORE_HUB) ? 'Read before the hub' : 'Finished';
}

function intakeRow(p, have) {
  const k = bookKey(p);
  const read = [['recent', 'Read recently'], ['earlier', 'Read a while ago']];
  let controls = '';
  if (!have) controls = chips(`s.${k}`, [['', 'Skip'], ...read, ['want', 'Want to read']], '', p.title) + rating(k, undefined, p.title);
  // On the list already: it can be marked read, but not taken off the list here.
  else if (have.status === 'to_read') controls = chips(`s.${k}`, [['want', 'On my list'], ...read], 'want', p.title) + rating(k, undefined, p.title);
  else if (have.status === 'finished' || have.status === 'dropped') controls = rating(k, have.rating, p.title);
  return pickRow({ name: p.title, sub: meta(p.author, p.year), have: have && haveNote(haveText(have)), controls });
}

export const intake = {
  title: 'Quick add books',
  nav: '/books',
  async render(ctx) {
    const index = bookIndex(await loadLibrary(ctx, LIBRARY_FIELDS));
    const groups = POPULAR_BOOKS.map((g) => {
      const have = g.books.map((p) => matchBook(index, p.title, p.author));
      return { id: g.id, name: g.name, rows: g.books.map((p, i) => intakeRow(p, have[i])), have: have.filter(Boolean).length };
    });
    return intakePage({
      heading: 'Quick add books',
      lede: 'Open a genre and tap what you\'ve read or want to read, then save once. <b>Read recently</b> counts as finished today (marked as an estimate); <b>a while ago</b> keeps it out of this year\'s count. A rating on its own counts as read.',
      back: { href: '/books', label: 'Back to Books' },
      groups,
      saveLabel: 'Save books',
    });
  },
  actions: {
    async save(form, ctx) {
      const items = [];
      for (const g of POPULAR_BOOKS) {
        for (const p of g.books) {
          const k = bookKey(p);
          const s = text(form, `s.${k}`);
          const base = { title: p.title, author: p.author, pages: p.pages, genres: p.genres, rating: num(form, `r.${k}`) };
          if (s === 'recent' || s === 'earlier') items.push({ ...base, status: 'finished', when: s });
          else if (s === 'want') items.push({ ...base, status: 'to_read' });
          else if (base.rating !== undefined) items.push(base);
        }
      }
      const r = await addBooks(ctx, items);
      return { flash: summary([[r.read, 'read'], [r.to_read, 'to read']], r.rated, 'Nothing new to save: pick Read or Want to read on a book first.') };
    },
  },
};

export default {
  title: 'Books',
  async render(ctx) {
    const l = await call(ctx, 'books_list', { limit: 100 });
    const finished = (l.finished || []).slice(0, 25);
    const shown = [...(l.reading || []), ...(l.to_read || []), ...finished];
    // The edit forms need each book's notes and genres, which the list rows leave out: one read for all of them.
    const stored = new Map((await ctx.store.getMany('books', shown.map((b) => b.id), { fields: EDIT_FIELDS })).map((b) => [b.id, b]));
    const edit = (b) => (stored.has(b.id) ? bookEdit(stored.get(b.id)) : '');
    const year = l.this_year || { finished: 0, pages: 0 };
    const section = (id, title, count, rows, empty) => `<section class="card" id="${id}">
${sectionHead(title, { count })}
${rows.length ? `<ul class="rows">${rows.join('')}</ul>` : empty}</section>`;
    return `<h1>Books</h1>
<p class="lede">${year.finished ? `${year.finished} book${year.finished === 1 ? '' : 's'} finished this year${year.pages ? `, ${year.pages.toLocaleString('en-US')} pages` : ''}.` : 'No books finished this year yet.'}</p>
<nav class="jump" aria-label="Sections"><a href="#reading">Reading</a><a href="#to-read">Want to read</a><a href="#finished">Finished</a><a href="#add">Add</a></nav>
${addForm(!l.counts.reading && !l.counts.to_read)}
${section('reading', 'Reading', l.counts.reading, (l.reading || []).map((b) => readingRow(b, edit(b))), emptyState('Nothing on the go', '<p>Start something from your list below.</p>'))}
${section('to-read', 'Want to read', l.counts.to_read, (l.to_read || []).map((b) => toReadRow(b, edit(b))), emptyState('Your list is empty', '<p>Add a book above, or ask Claude <q>what should I read next?</q></p>'))}
${section('finished', 'Finished', l.counts.finished, finished.map((b) => finishedRow(b, edit(b))), emptyState('No finished books yet', '<p>They show up here with your ratings.</p>'))}`;
  },
  actions: {
    async add(form, ctx) {
      const status = text(form, 'status') || 'to_read';
      await call(ctx, 'books_add', {
        title: text(form, 'title'), author: text(form, 'author'), status, pages: int(form, 'pages'), format: text(form, 'format'),
        rating: status === 'finished' ? num(form, 'rating') : undefined,
      });
      return { to_read: 'to-read', reading: 'reading', finished: 'finished' }[status];
    },
    async page(form, ctx) {
      const page = int(form, 'page');
      if (page !== undefined) await call(ctx, 'books_update', { book: text(form, 'id'), page });
      return 'reading';
    },
    async finish(form, ctx) {
      await call(ctx, 'books_update', { book: text(form, 'id'), status: 'finished', rating: num(form, 'rating') });
      return 'finished';
    },
    async start(form, ctx) {
      await call(ctx, 'books_update', { book: text(form, 'id'), status: 'reading' });
      return 'reading';
    },
    async drop(form, ctx) {
      await call(ctx, 'books_update', { book: text(form, 'id'), status: 'dropped' });
      return 'reading';
    },
    async remove(form, ctx) {
      await call(ctx, 'books_remove', { book: text(form, 'id') });
      return 'to-read';
    },
    async rate(form, ctx) {
      const rating = num(form, 'rating');
      if (rating !== undefined) await call(ctx, 'books_update', { book: text(form, 'id'), rating });
      return 'finished';
    },
    // The edit form sends every field; only the ones that differ from what is saved go to books_update.
    async edit(form, ctx) {
      const id = text(form, 'id');
      const b = id && (await ctx.store.get('books', id));
      if (!b || b.type !== 'book') return { flash: 'That book is no longer in your library.' };
      const args = {};
      const title = text(form, 'title');
      if (title && title !== b.title) args.title = title;
      const author = text(form, 'author') ?? '';
      if (author !== (b.author ?? '')) args.author = author;
      const pages = int(form, 'pages'); // books_update cannot clear a page count, so an emptied field keeps it
      if (pages !== undefined && pages !== b.pages) args.pages = pages;
      const status = text(form, 'status');
      if (status && status !== b.status) args.status = status;
      const rating = num(form, 'rating') ?? null;
      if (rating !== (b.rating ?? null)) args.rating = rating;
      const genres = listOf(text(form, 'genres'));
      if (!sameList(genres, b.genres)) args.genres = genres;
      const notes = plain(form, 'notes');
      if (notes !== (b.notes ?? '')) args.notes = notes;
      if (Object.keys(args).length) await call(ctx, 'books_update', { book: b.id, ...args }, { keepEmpty: true });
      return SECTION_OF[args.status || b.status] || 'reading';
    },
    async delete(form, ctx) {
      await call(ctx, 'books_remove', { book: text(form, 'id') });
      return SECTION_OF[text(form, 'from')] || 'reading';
    },
  },
};
