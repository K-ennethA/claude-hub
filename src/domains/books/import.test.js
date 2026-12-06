import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../../testing/sqlite-d1.js';
import { runTool } from '../../core/tools.js';
import { readCsv } from '../../core/csv.js';
import books from './index.js';
import { importBooks, booksSource } from './import.js';

const tools = new Map(books.tools.map((t) => [t.name, t]));
const call = (ctx, n, args = {}) => runTool(tools.get(n), args, ctx);

// Small synthetic exports, with the columns Goodreads and StoryGraph write.
const GOODREADS = `Book Id,Title,Author,Author l-f,Additional Authors,ISBN,ISBN13,My Rating,Average Rating,Publisher,Binding,Number of Pages,Year Published,Original Publication Year,Date Read,Date Added,Bookshelves,Bookshelves with positions,Exclusive Shelf,My Review,Spoiler,Private Notes,Read Count,Owned Copies
101,"The Glass Orchard (Orchard Cycle, #1)",Ada Example,"Example, Ada",,"=""0000000019""","=""9780000000019""",5,4.10,Some Press,Paperback,412,2001,1999,2023/05/14,2023/01/02,"fantasy, favourites","fantasy (#3), favourites (#1)",read,,,,2,0
102,"The Copper Orchard (Orchard Cycle, #2)",Ada Example,"Example, Ada",,"=""""","=""""",0,4.00,Some Press,Hardcover,388,2003,2003,,2023/06/01,to-read,to-read (#4),to-read,,,,0,0
103,Slow River Notes,Ben Sample,"Sample, Ben",,"=""""","=""9780000000026""",2,3.20,Other Press,Kindle Edition,250,2015,2015,,2022/11/20,"dnf, book-club","dnf (#1), book-club (#2)",dnf,,,,0,0
104,A Quiet Harbor,Cara Placeholder,"Placeholder, Cara",,"=""""","=""""",0,3.90,Other Press,Audible Audio,,2020,2020,,2024/02/02,currently-reading,currently-reading (#1),currently-reading,,,,0,0
105,,Nobody,,,,,0,,,,,,,,,,,to-read,,,,0,0
`;

const STORYGRAPH = `Title,Authors,Contributors,ISBN/UID,Format,Read Status,Date Added,Last Date Read,Dates Read,Read Count,Moods,Pace,Character- or Plot-Driven?,Strong Character Development?,Loveable Characters?,Diverse Characters?,Flawed Characters?,Star Rating,Review,Content Warnings,Content Warning Description,Tags,Owned?
The Glass Orchard,"Ada Example, Second Writer",,9780000000019,paperback,read,2023/01/02,2023/05/14,2023/05/01-2023/05/14,1,"adventurous, hopeful",medium,character,Yes,Yes,,,4.75,,,,,No
Star Ledger,Dee Fictional,,sg-uid-778,digital,did-not-finish,2024/04/01,2024/04/20,,0,dark,slow,plot,,,,,1.25,,,,sci-fi,No
Paper Lanterns,Eve Invented,,9780000000033,audio,paused,2024/05/05,,,0,"reflective, cozy",slow,character,,,,,,,,,,No
Tide Tables,Finn Madeup,,9780000000040,paperback,read,2024/06/01,2024/06/30,,1,funny,fast,plot,,,,,4.25,,,,"Book Club, romcom",No
`;

const rowsOf = (text) => readCsv(text, { maxRows: 100 });

test('which export a file is', () => {
  assert.equal(booksSource(rowsOf(GOODREADS).columns), 'goodreads');
  assert.equal(booksSource(rowsOf(STORYGRAPH).columns), 'storygraph');
  assert.equal(booksSource(['Name', 'Year']), null);
});

test('Goodreads: shelves, DNF, series, ISBNs, ratings, and books already in the hub', async () => {
  const ctx = testContext();
  // Already in the hub: one by ISBN under another title, one by title and author.
  await call(ctx, 'books_add', { title: 'Slow River Notes (Annotated)', author: 'Ben Sample', isbn: '978-0-00-000002-6' });
  await call(ctx, 'books_add', { title: 'A Quiet Harbor', author: 'Cara Placeholder', genres: ['mystery'] });

  const { rows, columns } = rowsOf(GOODREADS);
  const q0 = ctx.queries();
  const counts = await importBooks(ctx, rows, booksSource(columns));
  assert.ok(ctx.queries() - q0 <= 12, `${ctx.queries() - q0} queries`);
  assert.deepEqual(counts, { rows: 5, added: 2, updated: 2, unchanged: 0, skipped: 1 });

  const all = await ctx.store.list('books', { type: 'book', all: true });
  assert.equal(all.length, 4, 'no duplicates');
  const byTitle = (t) => all.find((b) => b.title === t);

  const glass = byTitle('The Glass Orchard');
  assert.equal(glass.status, 'finished');
  assert.equal(glass.rating, 10);
  assert.equal(glass.finished_date, '2023-05-14');
  assert.equal(glass.added_date, '2023-01-02');
  assert.equal(glass.times_read, 2);
  assert.equal(glass.year, 1999);
  assert.equal(glass.pages, 412);
  assert.equal(glass.format, 'print');
  assert.deepEqual(glass.genres, ['fantasy']);
  assert.deepEqual(glass.tags, ['favourites']);
  assert.equal(glass.imported_from, 'goodreads');

  const copper = byTitle('The Copper Orchard');
  assert.equal(copper.status, 'to_read');
  assert.equal(copper.rating, undefined, 'Goodreads 0 stars is not rated');

  const slow = byTitle('Slow River Notes (Annotated)');
  assert.equal(slow.status, 'dropped', 'a DNF shelf is dropped');
  assert.equal(slow.rating, 4);
  assert.equal(slow.format, 'ebook');
  assert.deepEqual(slow.tags, ['book club']);

  const harbor = byTitle('A Quiet Harbor');
  assert.equal(harbor.status, 'reading');
  assert.equal(harbor.format, 'audio');
  assert.deepEqual(harbor.genres, ['mystery']);

  // Series from "(Orchard Cycle, #1)", authors as creators, outside ids.
  const series = await ctx.store.linksOf({ rel: 'in_series', from: 'books', fields: ['name'] });
  assert.deepEqual(series.map((l) => [l.from[1], l.record.name, l.position]).sort((a, b) => a[2] - b[2]), [[glass.id, 'Orchard Cycle', 1], [copper.id, 'Orchard Cycle', 2]]);
  const by = await ctx.store.linksOf({ rel: 'by', from: 'books', fields: ['name'] });
  assert.ok(by.some((l) => l.from[1] === glass.id && l.record.name === 'Ada Example'));
  const ext = await ctx.store.findExternal([['isbn', '9780000000019'], ['goodreads', '103'], ['goodreads', '104']]);
  assert.deepEqual(ext.get('isbn:9780000000019'), ['books', glass.id]);
  assert.deepEqual(ext.get('goodreads:103'), ['books', slow.id]);

  // The same file again changes nothing and writes nothing.
  const q1 = ctx.queries();
  assert.deepEqual(await importBooks(ctx, rows, 'goodreads'), { rows: 5, added: 0, updated: 0, unchanged: 4, skipped: 1 });
  assert.ok(ctx.queries() - q1 <= 4, `${ctx.queries() - q1} queries for nothing to do`);
  assert.equal((await ctx.store.list('books', { type: 'book', all: true })).length, 4);
});

test('StoryGraph: quarter stars, did-not-finish, paused, moods, pace and tags; matches a Goodreads import by ISBN', async () => {
  const ctx = testContext();
  await importBooks(ctx, rowsOf(GOODREADS).rows, 'goodreads');
  const counts = await importBooks(ctx, rowsOf(STORYGRAPH).rows, 'storygraph');
  assert.deepEqual(counts, { rows: 4, added: 3, updated: 1, unchanged: 0, skipped: 0 });
  const all = await ctx.store.list('books', { type: 'book', all: true });
  const byTitle = (t) => all.find((b) => b.title === t);

  const glass = byTitle('The Glass Orchard');
  assert.equal(all.filter((b) => b.key === 'glass orchard').length, 1, 'same ISBN, same book');
  assert.equal(glass.rating, 10, 'a rating is only filled in when missing');
  assert.deepEqual(glass.tags, ['favourites']);
  assert.deepEqual(glass.moods, ['adventurous', 'hopeful'], 'StoryGraph moods are moods');
  assert.equal(glass.pace, 'medium');

  const star = byTitle('Star Ledger');
  assert.equal(star.status, 'dropped');
  assert.equal(star.dropped_date, '2024-04-20');
  assert.equal(star.rating, 2.5);
  assert.deepEqual(star.genres, ['sci-fi']);
  assert.equal(star.tags, undefined);
  assert.deepEqual(star.moods, ['dark']);
  assert.deepEqual((await ctx.store.findExternal([['storygraph', 'sg-uid-778']])).get('storygraph:sg-uid-778'), ['books', star.id]);

  const lanterns = byTitle('Paper Lanterns');
  assert.equal(lanterns.status, 'reading');
  assert.equal(lanterns.format, 'audio');
  assert.deepEqual(lanterns.tags, ['paused', 'cozy'], 'a mood StoryGraph does not have stays a tag');
  assert.deepEqual(lanterns.moods, ['reflective']);

  const tide = byTitle('Tide Tables');
  assert.equal(tide.rating, 8.5, '4.25 stars keeps its quarter');
  assert.equal(tide.finished_date, '2024-06-30');
  assert.deepEqual(tide.genres, ['romantic comedy']);
  assert.deepEqual(tide.tags, ['book club']);
  assert.deepEqual(tide.moods, ['funny']);
  assert.equal(tide.pace, 'fast');

  // Fractional ratings show as they are.
  const list = await call(ctx, 'books_list', { status: 'finished', sort: 'rating' });
  assert.ok(list.finished.some((b) => b.rating === 8.5));
});

test('a DNF book keeps its page and date when dropped by hand', async () => {
  const ctx = testContext();
  await call(ctx, 'books_add', { title: 'Long Winter Road', author: 'Gus Example', pages: 500, status: 'reading' });
  const r = await call(ctx, 'books_update', { book: 'Long Winter Road', status: 'dropped', page: 140 });
  assert.equal(r.book.status, 'dropped');
  assert.equal(r.book.page, 140);
  assert.equal(r.book.dropped_date, '2026-12-01');
  assert.equal(r.book.progress, 'stopped at page 140 of 500 (28%)');
});
