// Tolerant page-range parser used by every "which pages?" field of the organize feature
// (select box of the organize view, extract, insert from file, replace, split, merge).
//
//   parsePageRanges('1-5, 8, 12-', 80) → { ok, indices, groups, error, clamped, text }
//
// Accepted (case-insensitive, any amount of white space):
//   separators      , ; space | + &  "dan"
//   range marks     -  –  —  ..  ~  :  "s/d"  "s.d."  "sd"  "sampai"  "hingga"  "to"
//   open ranges     "12-" (to the last page) · "-5" (from page 1)
//   words           semua / all / *   genap / even   ganjil / odd   terakhir / akhir / last / end   pertama / awal
//   noise           "hal.", "halaman", "hlm.", "page(s)" in front of numbers
//   reversed ranges "9-4" (read as 4-9), duplicates, trailing separators
// A range that runs past the last page is cut at the last page (`clamped: true`); a page number that does not
// exist at all is an error — silently ignoring it would hide typing mistakes.

const MAX_GROUPS = 5000;

function fail(result, message) {
  result.ok = false;
  result.indices = [];
  result.groups = [];
  result.error = message;
  return result;
}

/**
 * @param {string} text
 * @param {number} pageCount
 * @returns {{ ok: boolean, indices: number[], groups: number[][], error: string|null, clamped: boolean, text: string }}
 *   indices: sorted unique 0-based page indexes · groups: one ascending index list per part, in the order typed
 */
export function parsePageRanges(text, pageCount) {
  const count = Math.max(0, Math.floor(Number(pageCount) || 0));
  const result = { ok: false, indices: [], groups: [], error: null, clamped: false, text: '' };
  let s = String(text ?? '').toLowerCase();
  // full-width digits (IME input) → ASCII
  s = s.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).trim();
  if (!s) return fail(result, 'Enter a page range.');
  if (!count) return fail(result, 'This document has no pages.');

  s = s.replace(/\b(?:halaman|hal|hlm|pages?)\b\.?/g, ' ');
  s = s.replace(/\b(?:terakhir|akhir|last|end)\b/g, String(count));
  s = s.replace(/\b(?:pertama|awal|first)\b/g, '1');
  s = s.replace(/\bs\s*\/\s*d\b|\bs\.d\.?|\bsd\b|\bsampai(?:\s+dengan)?\b|\bhingga\b|\bto\b|\.{2,}|[‐-―−~:]/g, '-');
  s = s.replace(/\s*-\s*/g, '-').replace(/-{2,}/g, '-');
  const parts = s.split(/(?:[,;\s|+&]+|\bdan\b|\band\b)+/).filter(Boolean);
  if (!parts.length) return fail(result, 'Enter a page range.');
  if (parts.length > MAX_GROUPS) return fail(result, 'The page range is too long.');

  const all = new Set();
  const labels = [];
  for (const part of parts) {
    let from;
    let to;
    let step = 1;
    let m;
    if (part === 'semua' || part === 'all' || part === '*') {
      from = 1;
      to = count;
    } else if (part === 'genap' || part === 'even') {
      from = 2;
      to = count;
      step = 2;
      if (count < 2) return fail(result, 'This document has no even pages.');
    } else if (part === 'ganjil' || part === 'odd') {
      from = 1;
      to = count;
      step = 2;
    } else if ((m = /^(\d{1,9})$/.exec(part))) {
      from = to = Number(m[1]);
      if (from < 1) return fail(result, 'Page numbers start at 1.');
      if (from > count) return fail(result, `Page ${from} does not exist — this document has only ${count} page${count === 1 ? '' : 's'}.`);
    } else if ((m = /^(\d{1,9})?-(\d{1,9})?$/.exec(part)) && (m[1] || m[2])) {
      from = m[1] ? Number(m[1]) : 1;
      to = m[2] ? Number(m[2]) : count;
      if (from < 1 || to < 1) return fail(result, 'Page numbers start at 1.');
      if (from > to) [from, to] = [to, from];
      if (from > count) return fail(result, `Page ${from} does not exist — this document has only ${count} page${count === 1 ? '' : 's'}.`);
      if (to > count) {
        to = count;
        result.clamped = true;
      }
    } else {
      return fail(result, `“${part}” is not a recognized page number or range. Example: 1-5, 8, 12-`);
    }
    const group = [];
    for (let p = from; p <= to; p += step) {
      group.push(p - 1);
      all.add(p - 1);
    }
    if (!group.length) continue;
    result.groups.push(group);
    labels.push(step === 2 ? (from === 2 ? 'even' : 'odd') : from === to ? String(from) : `${from}-${to}`);
  }
  if (!all.size) return fail(result, 'That range does not select any pages.');
  result.ok = true;
  result.indices = [...all].sort((a, b) => a - b);
  result.text = labels.join(', ');
  return result;
}

/** [0,1,2,4,7,8] → "1-3, 5, 8-9" (indexes are 0-based, the text is 1-based). */
export function formatPageRanges(indices) {
  const sorted = [...new Set(indices)].filter((i) => Number.isInteger(i) && i >= 0).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    out.push(j === i ? String(sorted[i] + 1) : `${sorted[i] + 1}-${sorted[j] + 1}`);
    i = j + 1;
  }
  return out.join(', ');
}

/** "3 pages" / "1 page". */
export function pagesLabel(n) {
  return `${Number(n).toLocaleString('en-US')} page${Number(n) === 1 ? '' : 's'}`;
}
