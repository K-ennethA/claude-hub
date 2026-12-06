// CSV a chunk at a time, for imports (Goodreads, StoryGraph, Letterboxd exports). A Worker has
// 10 ms of CPU and 50 queries per request, so a file of thousands of rows is read in pieces: each
// request parses the header and then at most `maxRows` rows from `offset` (a character position
// in the text), and says where the next piece starts. Nothing before `offset` is parsed again,
// so every request costs the same however far into the file it is.
//
// RFC 4180: fields separated by commas, quoted with "..." when they hold commas, quotes ("")
// or line breaks; CRLF or LF line ends; a UTF-8 byte order mark is skipped. Blank lines are skipped.

/**
 * Parses one record starting at `pos`. Returns { fields, end } where `end` is the position after
 * the record's line break, or null when the text ends inside a quoted field (a cut-off file).
 */
function readRecord(text, pos) {
  const fields = [];
  let i = pos;
  const n = text.length;
  for (;;) {
    let value = '';
    if (text[i] === '"') {
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q < 0) return null;
        value += text.slice(i, q);
        if (text[q + 1] === '"') {
          value += '"';
          i = q + 2;
        } else {
          i = q + 1;
          break;
        }
      }
      // Anything between the closing quote and the next separator is kept, as spreadsheets do.
      while (i < n && text[i] !== ',' && text[i] !== '\n' && text[i] !== '\r') value += text[i++];
    } else {
      let j = i;
      while (j < n && text[j] !== ',' && text[j] !== '\n' && text[j] !== '\r') j++;
      value = text.slice(i, j);
      i = j;
    }
    fields.push(value);
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '\r') i++;
    if (text[i] === '\n') i++;
    return { fields, end: i };
  }
}

const isBlank = (fields) => fields.length === 1 && fields[0].trim() === '';

/** The header (column names, trimmed) and where the first row starts. Throws on an empty file. */
export function csvHeader(text) {
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < text.length) {
    const r = readRecord(text, pos);
    if (!r) break;
    if (!isBlank(r.fields)) return { columns: r.fields.map((c) => c.trim()), start: r.end };
    pos = r.end;
  }
  throw new Error('The file is empty or not a CSV.');
}

/**
 * One piece of a CSV: rows as objects keyed by column name, starting at `offset` (0 = the first
 * row after the header). Stops after `maxRows` rows or about `maxChars` characters.
 * Returns { columns, rows, next, done, position, size }: `next` is the offset to pass for the
 * following piece (null when done); position/size say how far through the file it is.
 */
export function readCsv(text, { offset = 0, maxRows = 100, maxChars = 200_000 } = {}) {
  const { columns, start } = csvHeader(text);
  let pos = Math.max(start, Number(offset) || 0);
  const rows = [];
  const stopAt = pos + maxChars;
  while (pos < text.length && rows.length < maxRows && pos < stopAt) {
    const r = readRecord(text, pos);
    if (!r) {
      pos = text.length; // a quote never closed: the rest is one broken field, skip it
      break;
    }
    pos = r.end;
    if (isBlank(r.fields)) continue;
    const row = {};
    columns.forEach((c, i) => {
      row[c] = (r.fields[i] ?? '').trim();
    });
    rows.push(row);
  }
  const done = pos >= text.length;
  return { columns, rows, next: done ? null : pos, done, position: pos, size: text.length };
}

/** A date as exports write it ("2024/03/09", "2024-03-09", "2024-03-09 18:00") as YYYY-MM-DD, or undefined. */
export function csvDate(v) {
  const m = String(v ?? '').trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})\b/);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1000 || mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

/** A list in one cell ("fantasy, to-buy" or "dark; funny") as trimmed, lowercased, unique values. */
export function csvList(v) {
  return [...new Set(String(v ?? '').split(/[,;]/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
}

/** A whole number from a cell, or undefined (blank, 0 when `zero` is false, or not a number). */
export function csvInt(v, { zero = false } = {}) {
  const n = Number(String(v ?? '').trim().replace(/^="?|"$/g, ''));
  return Number.isInteger(n) && (zero ? n >= 0 : n > 0) && String(v ?? '').trim() !== '' ? n : undefined;
}
