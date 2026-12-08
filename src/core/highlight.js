// One notable thing about what was just logged, noticed by the server and said in the tool's
// message: a goal reached, a streak or a count that hit a round number, the first time back.
// Claude voices it ("confirm from the tool's message"), so the hub sounds like it is paying
// attention without Claude needing more data or more instructions. At most one per answer.
//
// Each domain computes its candidates from what it already read; anything that needs a query
// only asks when it could matter (a streak only on the day's first meal, a yearly count only on
// finishing a book).

/** 1 -> "1st", 22 -> "22nd", 113 -> "113th". */
export function ordinal(n) {
  const t = n % 100;
  const s = t >= 11 && t <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th';
  return `${n}${s}`;
}

/** Counts worth mentioning: the first few round numbers, then every 100 (and a year of days). */
export const MILESTONES = [5, 10, 25, 50, 75, 100, 150, 200, 250, 365];
export const isMilestone = (n, marks = MILESTONES) => Number.isInteger(n) && (marks.includes(n) || (n > 250 && n % 100 === 0));

/** The first candidate that applies, as a sentence ending in a full stop; '' when none does. */
export function highlight(...candidates) {
  const hit = candidates.find((c) => typeof c === 'string' && c.trim());
  return hit ? (/[.!?]$/.test(hit.trim()) ? hit.trim() : `${hit.trim()}.`) : '';
}
