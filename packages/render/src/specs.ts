/**
 * Product-type and theme specifications for catalogue expansion.
 *
 * This is the bridge between the renderer (which knows how to draw things) and
 * the catalogue planner in `@artisan-forge/core` (which knows nothing about
 * drawing and must stay dependency-free). Keeping the specs here means adding a
 * product type is one entry plus one renderer branch, and the catalogue grows
 * automatically.
 */

import type { ProductType } from './products.ts';
import { productLabel } from './products.ts';
import { THEMES } from './themes.ts';

export interface ProductSpec {
  id: ProductType;
  label: string;
  /**
   * Compact label for title disambiguation.
   *
   * "Monthly Planner With Writing Space" is accurate but 34 characters, which
   * rarely fits once a title is already at 133. These short forms are also
   * better copy: "2026 Calendar, ..., Ruled" reads like a real Etsy title.
   */
  shortLabel: string;
  dated: boolean;
  spansYears?: boolean;
  pagesPerFile: number;
  keywords: string[];
  priceMultiplier: number;
  orientations?: Array<'portrait' | 'landscape'>;
}

/**
 * Price multipliers are relative to the corpus median and reflect page count and
 * perceived value. A 53-page weekly planner priced the same as a single
 * year-at-a-glance sheet leaves money on one and looks overpriced on the other.
 */
export const PRODUCT_SPECS: ProductSpec[] = [
  {
    id: 'monthly-calendar',
    label: productLabel('monthly-calendar'),
    shortLabel: 'Monthly',
    dated: true,
    pagesPerFile: 12,
    priceMultiplier: 1,
    keywords: [
      'printable calendar', 'monthly calendar', 'wall calendar',
      'desk calendar', 'digital download calendar',
    ],
  },
  {
    id: 'monthly-planner-ruled',
    label: productLabel('monthly-planner-ruled'),
    shortLabel: 'Ruled',
    dated: true,
    pagesPerFile: 12,
    priceMultiplier: 1.15,
    keywords: [
      'monthly planner', 'planner printable', 'monthly organizer',
      'planner with notes', 'writing space planner',
    ],
  },
  {
    id: 'year-at-a-glance',
    label: productLabel('year-at-a-glance'),
    shortLabel: 'Year Overview',
    dated: true,
    pagesPerFile: 1,
    priceMultiplier: 0.65,
    keywords: [
      'year at a glance', 'yearly calendar', 'one page calendar',
      'annual calendar', 'year overview',
    ],
    // A twelve-month grid on one portrait page produces columns too narrow for
    // legible two-digit day numerals, so portrait is genuinely excluded.
    orientations: ['landscape'],
  },
  {
    id: 'weekly-planner',
    label: productLabel('weekly-planner'),
    shortLabel: 'Weekly',
    dated: true,
    pagesPerFile: 53,
    priceMultiplier: 1.6,
    keywords: [
      'weekly planner', 'weekly schedule', 'week planner printable',
      'weekly agenda', 'weekly organizer',
    ],
  },
  {
    id: 'academic-calendar',
    label: productLabel('academic-calendar'),
    shortLabel: 'Academic',
    dated: true,
    spansYears: true,
    pagesPerFile: 12,
    priceMultiplier: 1.25,
    keywords: [
      'academic calendar', 'school year calendar', 'teacher planner',
      'school calendar', 'classroom calendar',
    ],
  },
  {
    id: 'undated-monthly',
    label: productLabel('undated-monthly'),
    shortLabel: 'Undated',
    dated: false,
    pagesPerFile: 1,
    priceMultiplier: 0.75,
    keywords: [
      'undated planner', 'blank monthly calendar', 'perpetual calendar',
      'reusable planner', 'fill in calendar',
    ],
  },
];

/** Theme specs in the shape the catalogue planner expects. */
export const THEME_SPECS = THEMES.map((t) => ({
  id: t.id,
  label: t.label,
  keywords: t.keywords,
}));

/** Product specs in the shape the catalogue planner expects. */
export const PRODUCT_TYPE_SPECS = PRODUCT_SPECS.map((p) => ({
  id: p.id,
  label: p.label,
  shortLabel: p.shortLabel,
  dated: p.dated,
  spansYears: p.spansYears,
  pagesPerFile: p.pagesPerFile,
  keywords: p.keywords,
  priceMultiplier: p.priceMultiplier,
  orientations: p.orientations,
}));

const SPEC_INDEX = new Map(PRODUCT_SPECS.map((p) => [p.id as string, p]));

export function productSpec(id: string): ProductSpec {
  const spec = SPEC_INDEX.get(id);
  if (!spec) {
    throw new Error(
      `Unknown product type "${id}". Available: ${PRODUCT_SPECS.map((p) => p.id).join(', ')}`,
    );
  }
  return spec;
}
