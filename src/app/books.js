// /books: a reading list, what you're reading with page progress, and finished books with ratings.
import { esc } from '../html.js';
import { call, text, int, num, ratingSelect, hidden, fmtDay, meta, act, sectionHead, emptyState } from './shell.js';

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
</details></section>`;
}

function readingRow(b) {
  const progress = b.percent !== undefined
    ? `<div class="progress"><div class="bar" aria-hidden="true"><span style="width:${b.percent}%"></span></div><span class="pct" aria-hidden="true">${esc(b.percent)}%</span></div>`
    : '';
  return `<li><div class="what" style="flex-basis:100%"><b>${esc(b.title)}</b><div class="meta">${meta(b.author, b.format === 'audio' ? 'audiobook' : b.format, b.started_date && `since ${fmtDay(b.started_date)}`)}</div>
${progress}<div class="meta">${esc(b.progress || (b.pages ? `${b.pages} pages` : 'No page count yet'))}</div></div>
<div class="acts">
  <form class="inline" method="post">${hidden({ action: 'page', id: b.id })}<label class="sr" for="pg-${esc(b.id)}">Page you're on in ${esc(b.title)}</label><input class="num" id="pg-${esc(b.id)}" name="page" type="number" min="0" max="20000" value="${esc(b.page ?? '')}" placeholder="page" inputmode="numeric"><button class="primary">Update page</button></form>
  <form class="inline" method="post">${hidden({ action: 'finish', id: b.id })}${ratingSelect('rating', undefined, 'Rate', `Rate ${b.title}`)}<button>Finished</button></form>
  ${act('drop', { id: b.id }, 'Stop', { cls: 'ghost', label: `Stop reading ${b.title}`, confirm: `Stop reading ${b.title}? It stays in your history as dropped.` })}
</div></li>`;
}

function toReadRow(b) {
  return `<li><div class="what">${b.priority === 'high' ? '<span class="tag">High priority</span>' : ''}<b>${esc(b.title)}</b><div class="meta">${meta(b.author, b.pages && `${b.pages} pages`, (b.genres || []).slice(0, 3).join(', '), b.recommended_by && `from ${b.recommended_by}`)}</div></div>
<div class="acts">${act('start', { id: b.id }, 'Start reading', { label: `Start reading ${b.title}` })}${act('remove', { id: b.id }, 'Remove', { cls: 'ghost', label: `Remove ${b.title}`, confirm: `Remove ${b.title} from your list?` })}</div></li>`;
}

function finishedRow(b) {
  return `<li><div class="what"><b>${esc(b.title)}</b><div class="meta">${meta(b.author, b.finished_date && `finished ${fmtDay(b.finished_date)}`, b.pages && `${b.pages} pages`)}</div></div>
<div class="acts"><form class="inline" method="post">${hidden({ action: 'rate', id: b.id })}${ratingSelect('rating', b.rating, 'Rate', `Rate ${b.title}`)}<button>Save</button></form></div></li>`;
}

export default {
  title: 'Books',
  async render(ctx) {
    const l = await call(ctx, 'books_list', { limit: 100 });
    const finished = (l.finished || []).slice(0, 25);
    const year = l.this_year || { finished: 0, pages: 0 };
    const section = (id, title, count, rows, empty) => `<section class="card" id="${id}">
${sectionHead(title, { count })}
${rows.length ? `<ul class="rows">${rows.join('')}</ul>` : empty}</section>`;
    return `<h1>Books</h1>
<p class="lede">${year.finished ? `${year.finished} book${year.finished === 1 ? '' : 's'} finished this year${year.pages ? `, ${year.pages.toLocaleString('en-US')} pages` : ''}.` : 'No books finished this year yet.'}</p>
<nav class="jump" aria-label="Sections"><a href="#reading">Reading</a><a href="#to-read">Want to read</a><a href="#finished">Finished</a><a href="#add">Add</a></nav>
${addForm(!l.counts.reading && !l.counts.to_read)}
${section('reading', 'Reading', l.counts.reading, (l.reading || []).map(readingRow), emptyState('Nothing on the go', '<p>Start something from your list below.</p>'))}
${section('to-read', 'Want to read', l.counts.to_read, (l.to_read || []).map(toReadRow), emptyState('Your list is empty', '<p>Add a book above, or ask Claude <q>what should I read next?</q></p>'))}
${section('finished', 'Finished', l.counts.finished, finished.map(finishedRow), emptyState('No finished books yet', '<p>They show up here with your ratings.</p>'))}`;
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
  },
};
