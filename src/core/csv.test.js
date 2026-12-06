import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCsv, csvHeader, csvDate, csvList, csvInt } from './csv.js';

test('quotes, doubled quotes, line breaks in fields, CRLF and a byte order mark', () => {
  const text = '﻿Title,Notes,Year\r\n"Comma, Inside","He said ""hi""",2001\r\nPlain,"two\nlines",\r\n\r\nLast,x,1999';
  const r = readCsv(text);
  assert.deepEqual(r.columns, ['Title', 'Notes', 'Year']);
  assert.deepEqual(r.rows, [
    { Title: 'Comma, Inside', Notes: 'He said "hi"', Year: '2001' },
    { Title: 'Plain', Notes: 'two\nlines', Year: '' },
    { Title: 'Last', Notes: 'x', Year: '1999' },
  ]);
  assert.equal(r.done, true);
  assert.equal(r.next, null);
});

test('pieces: each starts where the last stopped, and together they are the whole file', () => {
  const lines = ['Name,N'];
  for (let i = 1; i <= 25; i++) lines.push(`"Item ${i}, with comma",${i}`);
  const text = `${lines.join('\n')}\n`;
  const seen = [];
  let offset = 0;
  let pieces = 0;
  for (;;) {
    const r = readCsv(text, { offset, maxRows: 10 });
    pieces++;
    assert.ok(r.rows.length <= 10);
    seen.push(...r.rows.map((x) => Number(x.N)));
    if (r.done) break;
    assert.ok(r.next > offset);
    offset = r.next;
  }
  assert.equal(pieces, 3);
  assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => i + 1));
  // A character budget stops a piece early too.
  assert.ok(readCsv(text, { maxChars: 50 }).rows.length < 10);
});

test('broken and empty files', () => {
  assert.throws(() => csvHeader(''), /empty/);
  assert.throws(() => csvHeader('\n\n'), /empty/);
  const r = readCsv('A,B\n1,2\n"never closed,3\n4,5');
  assert.deepEqual(r.rows, [{ A: '1', B: '2' }]);
  assert.equal(r.done, true);
});

test('cell helpers', () => {
  assert.equal(csvDate('2024/03/09'), '2024-03-09');
  assert.equal(csvDate('2024-3-9 18:00'), '2024-03-09');
  assert.equal(csvDate('09/03/2024'), undefined);
  assert.equal(csvDate(''), undefined);
  assert.deepEqual(csvList('Fantasy, to-buy; fantasy'), ['fantasy', 'to-buy']);
  assert.equal(csvInt('412'), 412);
  assert.equal(csvInt('0'), undefined);
  assert.equal(csvInt('0', { zero: true }), 0);
  assert.equal(csvInt(''), undefined);
  assert.equal(csvInt('4.5'), undefined);
});
