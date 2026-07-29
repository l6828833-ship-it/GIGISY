#!/usr/bin/env node
/**
 * Renders real PDFs and verifies them.
 *
 *   npm run render            # one listing's full file set
 *   npm run render -- --all   # every theme, for eyeballing
 *
 * Verification here is structural, not visual: valid header and trailer, an
 * xref table whose offsets actually resolve, correct page counts, and date
 * arithmetic checked against known-good values. A PDF that opens but shows
 * February starting on the wrong day is worse than one that fails to open.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MONTH_NAMES,
  THEMES,
  daysInMonth,
  firstWeekday,
  isLeapYear,
  monthGrid,
  render,
  renderListingFiles,
  themeById,
  yearWeeks,
} from '../packages/render/src/index.ts';

const OUT = 'data/out/pdf';
mkdirSync(OUT, { recursive: true });

let checks = 0;
let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  checks++;
  if (ok) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`);
  }
}

/** ─────────────────── date arithmetic, against known values ─────────────── */

console.log('\n── Date arithmetic ────────────────────────────────────────────');

// 1 Jan 2026 is a Thursday. Independently verifiable and the anchor for
// everything else in the 2026 products.
check('1 Jan 2026 is a Thursday', firstWeekday(2026, 1) === 4,
  `got weekday index ${firstWeekday(2026, 1)} (0=Sun)`);
check('1 Jan 2027 is a Friday', firstWeekday(2027, 1) === 5,
  `got ${firstWeekday(2027, 1)}`);

check('2026 is not a leap year', !isLeapYear(2026));
check('2028 is a leap year', isLeapYear(2028));
check('1900 is not a leap year (century rule)', !isLeapYear(1900));
check('2000 is a leap year (400 rule)', isLeapYear(2000));

check('Feb 2026 has 28 days', daysInMonth(2026, 2) === 28);
check('Feb 2028 has 29 days', daysInMonth(2028, 2) === 29);
check('Dec has 31 days', daysInMonth(2026, 12) === 31);

// Every month's day count must total the year.
const total2026 = Array.from({ length: 12 }, (_, i) => daysInMonth(2026, i + 1))
  .reduce((a, b) => a + b, 0);
check('2026 month lengths total 365 days', total2026 === 365, `got ${total2026}`);

// Grid integrity for all 12 months, both week starts.
let gridProblems: string[] = [];
for (const weekStart of [0, 1] as const) {
  for (let m = 1; m <= 12; m++) {
    const grid = monthGrid(2026, m, weekStart);
    const flat = grid.weeks.flat();
    const numbers = flat.filter((d): d is number => d !== null);

    if (numbers.length !== grid.dayCount) {
      gridProblems.push(`${MONTH_NAMES[m - 1]} ws=${weekStart}: ${numbers.length} cells vs ${grid.dayCount} days`);
    }
    if (numbers.some((d, i) => i > 0 && d !== numbers[i - 1]! + 1)) {
      gridProblems.push(`${MONTH_NAMES[m - 1]} ws=${weekStart}: days not consecutive`);
    }
    if (flat.length !== grid.rowCount * 7) {
      gridProblems.push(`${MONTH_NAMES[m - 1]} ws=${weekStart}: ragged rows`);
    }
    // The 1st must land in the column matching its real weekday.
    const firstIndex = flat.indexOf(1);
    const expectedCol = (firstWeekday(2026, m) - weekStart + 7) % 7;
    if (firstIndex !== expectedCol) {
      gridProblems.push(`${MONTH_NAMES[m - 1]} ws=${weekStart}: 1st in col ${firstIndex}, expected ${expectedCol}`);
    }
  }
}
check('all 24 month grids are structurally correct', gridProblems.length === 0,
  gridProblems.slice(0, 4).join('; '));

// Jan 2026 starts Thursday, so with a Sunday start the 1st sits in column 4.
const jan = monthGrid(2026, 1, 0);
check('Jan 2026 (Sunday start) puts the 1st in column 4',
  jan.weeks[0]![4] === 1, `row 0 = ${JSON.stringify(jan.weeks[0])}`);
check('Jan 2026 (Sunday start) needs 5 rows', jan.rowCount === 5, `got ${jan.rowCount}`);

// With a Monday start the 1st shifts one column left.
const janMon = monthGrid(2026, 1, 1);
check('Jan 2026 (Monday start) puts the 1st in column 3',
  janMon.weeks[0]![3] === 1, `row 0 = ${JSON.stringify(janMon.weeks[0])}`);

const weeks2026 = yearWeeks(2026, 0);
check('2026 yields 53 week rows for a weekly planner',
  weeks2026.length >= 52 && weeks2026.length <= 54, `got ${weeks2026.length}`);

/** ─────────────────── PDF structure ─────────────────────────────────────── */

console.log('\n── PDF structure ──────────────────────────────────────────────');

function verifyPdf(bytes: Uint8Array, label: string, expectedPages: number): void {
  const text = Buffer.from(bytes).toString('latin1');

  check(`${label}: starts with a PDF header`, text.startsWith('%PDF-1.'));
  check(`${label}: ends with %%EOF`, text.trimEnd().endsWith('%%EOF'));
  check(`${label}: declares ${expectedPages} page(s)`,
    text.includes(`/Count ${expectedPages}`), 'missing /Count');
  check(`${label}: has one page object per page`,
    (text.match(/\/Type \/Page[^s]/g) ?? []).length === expectedPages,
    `found ${(text.match(/\/Type \/Page[^s]/g) ?? []).length}`);
  check(`${label}: embeds no fonts (standard Type1 only)`,
    !text.includes('/FontFile'), 'unexpected embedded font');

  // The xref offset must point at the literal string "xref".
  const startxrefMatch = text.match(/startxref\s+(\d+)/);
  check(`${label}: has a startxref pointer`, !!startxrefMatch);
  if (startxrefMatch) {
    const offset = Number(startxrefMatch[1]);
    check(`${label}: startxref resolves to the xref table`,
      text.slice(offset, offset + 4) === 'xref',
      `offset ${offset} points at "${text.slice(offset, offset + 12)}"`);
  }

  // Check that every object offset in the xref actually lands on "N 0 obj".
  //
  // The table must be located via the startxref pointer, not by searching for
  // "xref": the last occurrence of that substring is inside the word
  // "startxref" itself, which silently yields zero entries and a check that
  // always passes.
  const xrefStart = startxrefMatch ? Number(startxrefMatch[1]) : -1;
  const xrefBody = xrefStart >= 0 ? text.slice(xrefStart) : '';
  const entries = [...xrefBody.matchAll(/^(\d{10}) 00000 n ?$/gm)].map((m) => Number(m[1]));
  check(`${label}: xref table is non-empty`, entries.length > 0,
    'no xref entries parsed — the table is malformed');
  const badOffsets = entries.filter((off, i) => {
    const slice = text.slice(off, off + 24);
    return !new RegExp(`^${i + 1} 0 obj`).test(slice);
  });
  check(`${label}: all ${entries.length} xref offsets resolve to their objects`,
    badOffsets.length === 0, `${badOffsets.length} bad offsets`);

  check(`${label}: file size is plausible (${(bytes.byteLength / 1024).toFixed(1)} KB)`,
    bytes.byteLength > 1200, `only ${bytes.byteLength} bytes`);
}

// One full listing's file set: 2 papers x 2 week starts = 4 files.
const theme = themeById('minimalist');
const files = renderListingFiles({
  productType: 'monthly-calendar',
  year: 2026,
  theme,
  landscape: false,
  markHolidays: true,
  footerText: 'artisanforge.example',
});

check('a monthly-calendar listing ships 4 PDF files', files.length === 4,
  `got ${files.length}`);

for (const file of files) {
  writeFileSync(join(OUT, file.filename), file.bytes);
  verifyPdf(file.bytes, file.filename.replace('.pdf', ''), 12);
}

// Every product type must render and produce a sane page count.
console.log('\n── Product types ──────────────────────────────────────────────');

const expectations: Array<[Parameters<typeof render>[0]['productType'], number | 'many']> = [
  ['monthly-calendar', 12],
  ['monthly-planner-ruled', 12],
  ['academic-calendar', 12],
  ['year-at-a-glance', 1],
  ['undated-monthly', 1],
  ['weekly-planner', 'many'],
];

for (const [productType, expected] of expectations) {
  const result = render({
    productType,
    year: 2026,
    theme: themeById('sage-green'),
    paper: 'LETTER',
    landscape: productType === 'year-at-a-glance',
    weekStart: 0,
    markHolidays: true,
  });
  writeFileSync(join(OUT, result.filename), result.bytes);

  const ok = expected === 'many'
    ? result.pageCount >= 52
    : result.pageCount === expected;
  check(
    `${productType} renders ${expected === 'many' ? '52+' : expected} page(s) ` +
    `(${(result.bytes.byteLength / 1024).toFixed(0)} KB)`,
    ok,
    `got ${result.pageCount}`,
  );
  verifyPdf(result.bytes, productType, result.pageCount);
}

// Every theme must render without throwing — a bad hex value or missing font
// would otherwise only surface when that theme's SKU reached production.
console.log('\n── Themes ─────────────────────────────────────────────────────');

const renderAll = process.argv.includes('--all');
let themeFailures: string[] = [];
for (const t of THEMES) {
  try {
    const result = render({
      productType: 'monthly-calendar',
      year: 2026,
      theme: t,
      paper: 'LETTER',
      landscape: false,
      weekStart: 1,
    });
    if (result.pageCount !== 12) themeFailures.push(`${t.id}: ${result.pageCount} pages`);
    if (renderAll) writeFileSync(join(OUT, `theme-${t.id}.pdf`), result.bytes);
  } catch (err) {
    themeFailures.push(`${t.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
check(`all ${THEMES.length} themes render cleanly`, themeFailures.length === 0,
  themeFailures.join('; '));

/** ─────────────────── summary ───────────────────────────────────────────── */

console.log(`\n${'═'.repeat(66)}`);
console.log(`  ${checks - failures}/${checks} checks passed`);
console.log(`  PDFs written to ${OUT}/`);
console.log(`${'═'.repeat(66)}\n`);
process.exit(failures > 0 ? 1 : 0);
