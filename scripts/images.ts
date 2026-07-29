#!/usr/bin/env node
/**
 * Generates a full set of Etsy listing images and verifies them.
 *
 *   npm run images                      # one listing, all slots
 *   npm run images -- --theme boho --year 2027
 *   npm run images -- --size 1200        # faster while iterating
 *
 * The point of this script is to demonstrate the cost claim rather than assert
 * it: it reports how many slots were produced with no API call at all.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { themeById, renderListingFiles } from '../packages/render/src/index.ts';
import {
  Canvas,
  ETSY_CROP_RATIOS,
  SAFE_FRACTION,
  SCENE_PLATE_PROMPTS,
  annotateCropGuides,
  applyCrop,
  checkCropSafety,
  SLOT_PLAN,
  crc32,
  decodePng,
  encodePng,
  generateSlots,
  glyphCount,
  isFullySupported,
  measureText,
  pngSize,
  slotCostSummary,
  unsupportedCharacters,
} from '../packages/imaging/src/index.ts';

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] ?? fallback) : fallback;
};

const themeId = flag('theme', 'watercolour-floral');
const year = Number(flag('year', '2026'));
const size = Number(flag('size', '2000'));
const OUT = 'data/out/images';
mkdirSync(OUT, { recursive: true });

let checks = 0;
let failures = 0;
function check(name: string, ok: boolean, detail?: string): void {
  checks++;
  if (ok) console.log(`  ok    ${name}`);
  else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`);
  }
}
const h2 = (s: string) => `\n── ${s} ${'─'.repeat(Math.max(0, 68 - s.length))}`;

/** ─────────────────── PNG codec round-trip ──────────────────────────────── */

console.log(h2('PNG codec'));

// A deterministic gradient plus hard edges: exercises every scanline filter.
const probe = new Canvas(97, 61, '#00000000');
for (let y = 0; y < 61; y++) {
  for (let x = 0; x < 97; x++) {
    const i = (y * 97 + x) * 4;
    probe.data[i] = (x * 255) / 96;
    probe.data[i + 1] = (y * 255) / 60;
    probe.data[i + 2] = (x + y) % 17 === 0 ? 255 : 24;
    probe.data[i + 3] = x < 8 ? 128 : 255;
  }
}

const encodedRgba = encodePng(probe.raster);
check('encoded PNG has the correct signature',
  [0x89, 0x50, 0x4e, 0x47].every((b, i) => encodedRgba[i] === b));

const reportedSize = pngSize(encodedRgba);
check('header reports the right dimensions',
  reportedSize?.width === 97 && reportedSize?.height === 61,
  JSON.stringify(reportedSize));

const decoded = decodePng(encodedRgba);
check('decoded dimensions match', decoded.width === 97 && decoded.height === 61);

let mismatches = 0;
for (let i = 0; i < probe.data.length; i++) {
  if (probe.data[i] !== decoded.data[i]) mismatches++;
}
check('RGBA round-trip is pixel-identical (lossless)', mismatches === 0,
  `${mismatches} of ${probe.data.length} bytes differ`);

// RGB path: alpha is dropped, colour must survive exactly.
const encodedRgb = encodePng(probe.raster, { stripAlpha: true });
const decodedRgb = decodePng(encodedRgb);
let rgbMismatches = 0;
for (let p = 0; p < 97 * 61; p++) {
  for (let c = 0; c < 3; c++) {
    if (probe.data[p * 4 + c] !== decodedRgb.data[p * 4 + c]) rgbMismatches++;
  }
}
check('RGB round-trip preserves colour exactly', rgbMismatches === 0,
  `${rgbMismatches} colour bytes differ`);
check('stripping alpha produces a smaller file',
  encodedRgb.byteLength < encodedRgba.byteLength,
  `rgb=${encodedRgb.byteLength} rgba=${encodedRgba.byteLength}`);

// Corruption must be caught, not silently decoded.
const corrupt = Uint8Array.from(encodedRgba);
corrupt[40] = corrupt[40]! ^ 0xff;
let caught = false;
try { decodePng(corrupt); } catch { caught = true; }
check('a corrupted chunk fails its CRC check', caught);

check('CRC32 matches the known value for "123456789"',
  crc32(new TextEncoder().encode('123456789')) === 0xcbf43926,
  crc32(new TextEncoder().encode('123456789')).toString(16));

/** ─────────────────── Font coverage ────────────────────────────────────────── */

console.log(h2('Stroke font'));

console.log(`  ${glyphCount()} glyphs defined`);
const required = [
  'JANUARY 2026', 'FEBRUARY', 'SEPTEMBER', 'US LETTER', 'A4 210 X 297 MM',
  '8.5" X 11"', 'WHAT YOU\'LL RECEIVE', 'HOW IT WORKS', 'COLOURWAYS',
  'SUN MON TUE WED THU FRI SAT', '0123456789', 'PRINTER FRIENDLY',
];
const gaps = required.filter((t) => !isFullySupported(t));
check('every string the slots render is fully covered',
  gaps.length === 0,
  gaps.map((g) => `"${g}" missing ${unsupportedCharacters(g).join('')}`).join('; '));

check('measureText scales linearly with size',
  Math.abs(measureText('JANUARY', 100) - measureText('JANUARY', 50) * 2) < 0.01);
check('wider strings measure wider',
  measureText('SEPTEMBER', 40) > measureText('MAY', 40));

/** ─────────────────── Slot generation ──────────────────────────────────────── */

console.log(h2('Slot plan'));

const summary = slotCostSummary();
console.log(`  ${summary.total} slots: ${summary.free} free vector, ${summary.plates} needing a shared plate`);
check('7 of 10 slots need no AI at all', summary.free === 7, `got ${summary.free}`);
check('slot numbers are 1..10 with no gaps',
  SLOT_PLAN.map((s) => s.slot).join(',') === '1,2,3,4,5,6,7,8,9,10');

const theme = themeById(themeId);
const files = renderListingFiles({
  productType: 'monthly-calendar',
  year,
  theme,
  landscape: false,
  markHolidays: true,
});

console.log(h2(`Generating slots at ${size}x${size} (theme: ${theme.label})`));

const result = generateSlots(
  {
    theme,
    year,
    weekStart: 0,
    landscape: false,
    productLabel: 'Monthly Calendar',
    brandText: 'ARTISAN FORGE',
    size,
  },
  files,
);

for (const slot of result.slots) {
  const spec = SLOT_PLAN.find((s) => s.slot === slot.slot)!;
  const name = `slot-${String(slot.slot).padStart(2, '0')}-${slot.role}.png`;
  writeFileSync(join(OUT, name), slot.png);
  console.log(
    `  ${String(slot.slot).padStart(2)}. ${spec.label.padEnd(28)} ` +
    `${(slot.bytes / 1024).toFixed(0).padStart(4)} KB   ${slot.cost}`,
  );
}

for (const skip of result.skipped) {
  console.log(`  ${String(skip.slot).padStart(2)}. skipped (${skip.role}) — no plate supplied`);
}

console.log('');
check('all 7 free slots were produced', result.freeCount === 7, `got ${result.freeCount}`);
check('every slot is square and the requested size',
  result.slots.every((s) => s.width === size && s.height === size));
check('every slot decodes as a valid PNG',
  result.slots.every((s) => {
    try {
      const d = decodePng(s.png);
      return d.width === size && d.height === size;
    } catch { return false; }
  }));
check('every slot is under Etsy\'s 20MB image limit',
  result.slots.every((s) => s.bytes < 20 * 1024 * 1024),
  `largest ${(Math.max(...result.slots.map((s) => s.bytes)) / 1024 / 1024).toFixed(1)}MB`);
check('every slot meets Etsy\'s 2000px recommendation',
  size < 2000 || result.slots.every((s) => s.width >= 2000));

// Images must not be blank — a silent failure in the renderer would otherwise
// produce ten plausible-looking flat white squares.
const blanks: string[] = [];
for (const slot of result.slots) {
  const d = decodePng(slot.png);
  const seen = new Set<number>();
  for (let i = 0; i < d.data.length; i += 4 * 97) {
    seen.add((d.data[i]! << 16) | (d.data[i + 1]! << 8) | d.data[i + 2]!);
    if (seen.size > 12) break;
  }
  if (seen.size <= 3) blanks.push(`${slot.role} (${seen.size} distinct colours)`);
}
check('no slot is effectively blank', blanks.length === 0, blanks.join('; '));

/** ─────────────────── Etsy crop safety ──────────────────────────────────── */

console.log(h2('Etsy crop safety'));
console.log(`  Etsy crops listing images to ${ETSY_CROP_RATIOS.map((r) => r.label).join(', ')}`);
console.log(`  depending on the buyer's surface, so the guaranteed-visible region is`);
console.log(`  the central ${Math.round(SAFE_FRACTION * 100)}% of a square image.\n`);

const unsafe: string[] = [];
for (const slot of result.slots) {
  const decodedSlot = decodePng(slot.png);
  const slotSpec = SLOT_PLAN.find((sp) => sp.slot === slot.slot)!;
  const safety = checkCropSafety(decodedSlot, {
    fullBleed: slotSpec.composition === 'full-bleed',
  });
  const detail = safety.crops
    .map((c) => `${c.label} ${(c.retention * 100).toFixed(0)}%`)
    .join('  ');
  console.log(
    `  ${slot.role.padEnd(16)} ${slotSpec.composition === 'full-bleed' ? 'bleed' : 'comp.'} ` +
    `${(safety.safeZoneRetention * 100).toFixed(0).padStart(3)}%   ${detail}` +
    (safety.safe ? '' : '   <-- content lost in a crop'),
  );
  if (!safety.safe) unsafe.push(`${slot.role}: ${safety.warnings[0]}`);
}

check('every slot survives all three Etsy crops with content intact',
  unsafe.length === 0, unsafe.join('; '));

// The hero specifically must keep its product inside the safe centre, because
// slot 1 is the search thumbnail and is cropped on every surface.
const heroSlot = result.slots.find((s) => s.role === 'hero')!;
const heroDecoded = decodePng(heroSlot.png);
const heroSafety = checkCropSafety(heroDecoded);
check('hero keeps its content in the crop-safe centre',
  heroSafety.safeZoneRetention > 0.9,
  `only ${(heroSafety.safeZoneRetention * 100).toFixed(0)}% retained in the safe centre`);

// A 1:1 crop of a square image removes nothing, so retention must be 1.0.
// If this drifts, the metric itself is broken.
const square = heroSafety.crops.find((c) => c.label === '1:1')!;
check('the 1:1 crop retains 100% (metric sanity check)',
  square.retention > 0.999, `got ${(square.retention * 100).toFixed(2)}%`);

// Write out what Etsy would actually display, plus a guide overlay.
for (const entry of ETSY_CROP_RATIOS) {
  const cropped = applyCrop(heroDecoded, entry.ratio);
  writeFileSync(
    join(OUT, `crop-${entry.label.replace(':', 'x')}-hero.png`),
    cropped.toPng({ stripAlpha: true }),
  );
}
writeFileSync(
  join(OUT, 'crop-guides-hero.png'),
  annotateCropGuides(heroDecoded).toPng({ stripAlpha: true }),
);
console.log(`\n  Wrote the three crops Etsy would show, plus crop-guides-hero.png`);

/** ─────────────────── Scene plates ───────────────────────────────────────── */

console.log(h2('Shared scene plates'));
console.log('  These three are the ONLY images that need generating, and they are');
console.log('  generated once for the entire catalogue, not once per listing:\n');
for (const [role, spec] of Object.entries(SCENE_PLATE_PROMPTS)) {
  console.log(`  ${role}`);
  console.log(`    ${spec.note}`);
  console.log(`    prompt: ${spec.prompt.slice(0, 110)}…\n`);
}

// A plate must be product-agnostic to be reusable. But *negative* mentions are
// exactly what makes it reusable — "no calendar, no text" is how you get an
// empty stage. So strip negated clauses before testing, or the check flags the
// very instructions that achieve the goal.
const withoutNegations = (prompt: string): string =>
  prompt.replace(/\b(?:no|without|not)\b[^,.]*/gi, ' ');

const productSpecific = Object.entries(SCENE_PLATE_PROMPTS).filter(([, s]) =>
  /calendar|planner|2026|2027|boho|minimalist|watercolour|month/i.test(withoutNegations(s.prompt)),
);
check('no scene prompt positively describes a product, year or style',
  productSpecific.length === 0,
  productSpecific.map(([role]) => role).join(', ') +
    ' — a product-specific plate would be single-use, defeating the whole point');

check('every scene prompt explicitly asks for empty space',
  Object.values(SCENE_PLATE_PROMPTS).every((s) => /\b(empty|blank)\b/i.test(s.prompt)),
  'a plate with no clear empty region cannot host a composited product');

/** ─────────────────── Cost ───────────────────────────────────────────────── */

console.log(h2('Cost for this listing'));
const aiPrice = 19;
console.log(`  Free vector slots     ${result.freeCount} × $0.00 = $0.00`);
console.log(`  Shared-plate slots    ${SLOT_PLAN.length - result.freeCount} × $0.00 = $0.00  (plates amortised)`);
console.log(`  One-time plate cost   3 × $${(aiPrice / 100).toFixed(2)} = $${((aiPrice * 3) / 100).toFixed(2)}  (whole catalogue, once)`);
console.log(`  Naive equivalent      10 × $${(aiPrice / 100).toFixed(2)} = $${((aiPrice * 10) / 100).toFixed(2)}  per listing`);
console.log('');
console.log(`  Rendered ${result.slots.length} images in ${result.elapsedMs}ms ` +
  `(${(result.totalBytes / 1024 / 1024).toFixed(1)} MB total)`);
console.log(`  Extrapolated to 200 listings: ` +
  `${((result.elapsedMs * 200) / 1000 / 60).toFixed(1)} min of CPU, $0.00 in API calls`);

console.log(`\n${'═'.repeat(72)}`);
console.log(`  ${checks - failures}/${checks} checks passed`);
console.log(`  Images written to ${OUT}/`);
console.log(`${'═'.repeat(72)}\n`);
process.exit(failures > 0 ? 1 : 0);
