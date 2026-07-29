#!/usr/bin/env node
/**
 * Renders the instruction cover sheet and verifies its clickable links.
 *
 *   npm run cover
 *
 * Link annotations are the one part of this product that silently fails: a PDF
 * with a broken /Annots array still opens perfectly and simply does nothing when
 * clicked. So this parses the emitted PDF back and confirms the annotations are
 * present, well-formed and pointing at the right URLs.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  renderCoverSheet,
  renderListingFiles,
  themeById,
} from '../packages/render/src/index.ts';

const OUT = 'data/out/pdf';
mkdirSync(OUT, { recursive: true });

let checks = 0;
let failures = 0;
const check = (name: string, ok: boolean, detail?: string): void => {
  checks++;
  if (ok) console.log(`  ok    ${name}`);
  else { failures++; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`); }
};

const TEMPLATE_URLS: Record<string, string> = {
  'monthly-calendar-2026-boho-us-letter-portrait-sunday-start.pdf':
    'https://www.canva.com/design/EXAMPLE1/view?utm_content=EXAMPLE1&mode=preview',
  'monthly-calendar-2026-boho-us-letter-portrait-monday-start.pdf':
    'https://www.canva.com/design/EXAMPLE2/view?utm_content=EXAMPLE2&mode=preview',
  'monthly-calendar-2026-boho-a4-portrait-sunday-start.pdf':
    'https://www.canva.com/design/EXAMPLE3/view?utm_content=EXAMPLE3&mode=preview',
  'monthly-calendar-2026-boho-a4-portrait-monday-start.pdf':
    'https://www.canva.com/design/EXAMPLE4/view?utm_content=EXAMPLE4&mode=preview',
};

console.log('\n── Cover sheet ────────────────────────────────────────────────');

const theme = themeById('boho');
const cover = renderCoverSheet({
  productTitle: '2026 Monthly Calendar — Boho Neutral',
  theme,
  links: Object.entries(TEMPLATE_URLS).map(([filename, url], i) => ({
    label: filename.includes('a4') ? 'A4 (210 x 297 mm)' : 'US Letter (8.5" x 11")',
    url,
    note: `${filename.includes('monday') ? 'Monday' : 'Sunday'} start · 12 pages`,
  })),
  includedFiles: [
    'US Letter (8.5" x 11") · Sunday start · 12 pages',
    'US Letter (8.5" x 11") · Monday start · 12 pages',
    'A4 (210 x 297 mm) · Sunday start · 12 pages',
    'A4 (210 x 297 mm) · Monday start · 12 pages',
  ],
  shopName: 'Artisan Forge',
});

writeFileSync(join(OUT, cover.filename), cover.bytes);
console.log(`  wrote ${cover.filename} (${(cover.bytes.byteLength / 1024).toFixed(1)} KB)`);

const text = Buffer.from(cover.bytes).toString('latin1');

check('cover sheet reports 4 links', cover.linkCount === 4, `got ${cover.linkCount}`);
check('PDF declares link annotations',
  (text.match(/\/Subtype \/Link/g) ?? []).length === 4,
  `found ${(text.match(/\/Subtype \/Link/g) ?? []).length}`);
check('page references an /Annots array', /\/Annots \[[\d\sR]+\]/.test(text));
check('each annotation carries a URI action',
  (text.match(/\/S \/URI \/URI \(/g) ?? []).length === 4);
check('link borders are suppressed',
  (text.match(/\/Border \[0 0 0\]/g) ?? []).length === 4);

for (const url of Object.values(TEMPLATE_URLS)) {
  check(`URL is embedded verbatim: …${url.slice(-18)}`, text.includes(url));
}

// Rects must be non-degenerate and inside the page box, or the click target
// either does not exist or sits off the page.
const rects = [...text.matchAll(/\/Rect \[([\d.\s-]+)\]/g)].map((m) =>
  m[1]!.trim().split(/\s+/).map(Number),
);
check('all annotation rects parsed', rects.length === 4, `got ${rects.length}`);
check('every rect has positive area',
  rects.every((r) => r.length === 4 && r[2]! > r[0]! && r[3]! > r[1]!),
  JSON.stringify(rects));
check('every rect lies inside the US Letter page box',
  rects.every((r) => r[0]! >= 0 && r[1]! >= 0 && r[2]! <= 612 && r[3]! <= 792),
  JSON.stringify(rects));
check('rects do not overlap (each row is its own target)',
  rects.every((a, i) => rects.every((b, j) => i === j || a[3]! <= b[1]! || b[3]! <= a[1]!)),
  'two link rows overlap, so one would swallow the other\'s clicks');

console.log('\n── Listing file set with cover sheet ───────────────────────────');

const files = renderListingFiles({
  productType: 'monthly-calendar',
  year: 2026,
  theme,
  landscape: false,
  markHolidays: true,
  templateUrls: TEMPLATE_URLS,
  shopName: 'Artisan Forge',
});

for (const f of files) {
  console.log(`  ${f.filename.padEnd(58)} ${String(f.pageCount).padStart(2)}pp  ${(f.bytes.byteLength / 1024).toFixed(0).padStart(4)} KB`);
}

check('listing ships 5 files (cover + 4 calendars)', files.length === 5, `got ${files.length}`);
check('the cover sheet sorts first', files[0]!.filename.startsWith('00-'), files[0]!.filename);
check('within Etsy\'s 5-file limit', files.length <= 5);
check('every file is under Etsy\'s 20MB per-file limit',
  files.every((f) => f.bytes.byteLength < 20 * 1024 * 1024));
check('cover sheet is a single page', files[0]!.pageCount === 1);

const printOnly = renderListingFiles({
  productType: 'year-at-a-glance',
  year: 2026,
  theme,
  landscape: true,
  includeCoverSheet: true,
});
check('a print-only product still gets a cover sheet', printOnly.length === 5);
check('print-only cover sheet advertises no dead links',
  !Buffer.from(printOnly[0]!.bytes).toString('latin1').includes('/Subtype /Link'));

console.log(`\n${'═'.repeat(66)}`);
console.log(`  ${checks - failures}/${checks} checks passed`);
console.log(`${'═'.repeat(66)}\n`);
process.exit(failures > 0 ? 1 : 0);
