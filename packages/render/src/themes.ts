/**
 * Visual themes.
 *
 * Style is the primary axis of legitimate product differentiation on Etsy —
 * "boho calendar" and "minimalist calendar" are different searches, different
 * buyers and different listings, not duplicates of each other. Making style pure
 * data means adding a tenth theme multiplies the entire catalogue by 10/9
 * without touching a renderer.
 *
 * Every palette here is chosen to survive a home inkjet printer: no
 * near-white grid lines that vanish, no dense fills that soak a page, and text
 * colours that stay legible when a cartridge is running low.
 */

import type { StandardFont } from './pdf.ts';

export interface Theme {
  id: string;
  /** Buyer-facing name, used in titles and tags. */
  label: string;
  /** Search terms this theme legitimately targets. */
  keywords: string[];

  page: string;
  /** Behind the month name / masthead. */
  headerBg: string;
  headerText: string;
  /** Weekday column headers. */
  weekdayBg: string;
  weekdayText: string;
  /** Day-of-month numerals. */
  dayText: string;
  /** Saturday and Sunday numerals, when the theme distinguishes them. */
  weekendText: string;
  gridLine: string;
  /** Subtle interior rules inside a day cell, for writing space. */
  ruleLine: string;
  accent: string;
  mutedText: string;

  titleFont: StandardFont;
  bodyFont: StandardFont;
  /** Tracking applied to the masthead, in points. */
  titleTracking: number;
  /** Draw a filled band behind weekday headers? */
  weekdayBand: boolean;
  /** Draw the outer box around the grid? */
  gridOutline: boolean;
  /** Alternate cell shading for weekends. */
  shadeWeekends: boolean;
  /** Ruled writing lines inside each day cell. */
  ruledCells: boolean;
}

export const THEMES: Theme[] = [
  {
    id: 'minimalist',
    label: 'Minimalist',
    keywords: ['minimalist calendar', 'simple calendar', 'clean calendar'],
    page: '#ffffff',
    headerBg: '#ffffff',
    headerText: '#1a1a1a',
    weekdayBg: '#ffffff',
    weekdayText: '#8a8a8a',
    dayText: '#1a1a1a',
    weekendText: '#9a9a9a',
    gridLine: '#e2e2e2',
    ruleLine: '#f2f2f2',
    accent: '#1a1a1a',
    mutedText: '#9a9a9a',
    titleFont: 'Helvetica',
    bodyFont: 'Helvetica',
    titleTracking: 5,
    weekdayBand: false,
    gridOutline: false,
    shadeWeekends: false,
    ruledCells: false,
  },
  {
    id: 'boho',
    label: 'Boho Neutral',
    keywords: ['boho calendar', 'neutral calendar', 'earthy calendar'],
    page: '#fdfaf5',
    headerBg: '#e8dccb',
    headerText: '#5c4433',
    weekdayBg: '#f0e6d8',
    weekdayText: '#8a6d55',
    dayText: '#4a382b',
    weekendText: '#b08968',
    gridLine: '#ddcdb8',
    ruleLine: '#efe6d9',
    accent: '#b07d42',
    mutedText: '#a0887a',
    titleFont: 'Times-Roman',
    bodyFont: 'Helvetica',
    titleTracking: 3,
    weekdayBand: true,
    gridOutline: false,
    shadeWeekends: true,
    ruledCells: false,
  },
  {
    id: 'watercolour-floral',
    label: 'Watercolour Floral',
    keywords: ['watercolor calendar', 'floral calendar', 'botanical calendar'],
    page: '#fffdfd',
    headerBg: '#f6e3e8',
    headerText: '#7d4a5c',
    weekdayBg: '#fbeef1',
    weekdayText: '#a8697d',
    dayText: '#4f3a42',
    weekendText: '#c08a9c',
    gridLine: '#eed6dd',
    ruleLine: '#f8ecef',
    accent: '#c2708a',
    mutedText: '#a98b95',
    titleFont: 'Times-Italic',
    bodyFont: 'Helvetica',
    titleTracking: 2,
    weekdayBand: true,
    gridOutline: false,
    shadeWeekends: false,
    ruledCells: false,
  },
  {
    id: 'elegant',
    label: 'Elegant',
    keywords: ['elegant calendar', 'classic calendar', 'formal calendar'],
    page: '#ffffff',
    headerBg: '#ffffff',
    headerText: '#1c1c22',
    weekdayBg: '#ffffff',
    weekdayText: '#6b6b74',
    dayText: '#1c1c22',
    weekendText: '#8b8b94',
    gridLine: '#d4d4da',
    ruleLine: '#eeeef1',
    accent: '#8a7a5c',
    mutedText: '#8b8b94',
    titleFont: 'Times-Roman',
    bodyFont: 'Times-Roman',
    titleTracking: 6,
    weekdayBand: false,
    gridOutline: true,
    shadeWeekends: false,
    ruledCells: false,
  },
  {
    id: 'colourful',
    label: 'Colourful',
    keywords: ['colorful calendar', 'bright calendar', 'rainbow calendar'],
    page: '#ffffff',
    headerBg: '#2f6f8f',
    headerText: '#ffffff',
    weekdayBg: '#e4f0f6',
    weekdayText: '#2f6f8f',
    dayText: '#22303a',
    weekendText: '#d9704e',
    gridLine: '#c8dde8',
    ruleLine: '#eaf4f8',
    accent: '#d9704e',
    mutedText: '#6f8794',
    titleFont: 'Helvetica-Bold',
    bodyFont: 'Helvetica',
    titleTracking: 1,
    weekdayBand: true,
    gridOutline: true,
    shadeWeekends: true,
    ruledCells: false,
  },
  {
    id: 'sage-green',
    label: 'Sage Green',
    keywords: ['sage green calendar', 'green calendar', 'nature calendar'],
    page: '#fbfdfa',
    headerBg: '#dfe8dc',
    headerText: '#3f5240',
    weekdayBg: '#ecf2ea',
    weekdayText: '#5f7560',
    dayText: '#37453a',
    weekendText: '#87a189',
    gridLine: '#d3e0d1',
    ruleLine: '#eef4ed',
    accent: '#6f8f70',
    mutedText: '#8aa08c',
    titleFont: 'Helvetica',
    bodyFont: 'Helvetica',
    titleTracking: 4,
    weekdayBand: true,
    gridOutline: false,
    shadeWeekends: false,
    ruledCells: false,
  },
  {
    id: 'monochrome-bold',
    label: 'Monochrome Bold',
    keywords: ['black and white calendar', 'bold calendar', 'modern calendar'],
    page: '#ffffff',
    headerBg: '#111111',
    headerText: '#ffffff',
    weekdayBg: '#111111',
    weekdayText: '#ffffff',
    dayText: '#111111',
    weekendText: '#777777',
    gridLine: '#111111',
    ruleLine: '#e6e6e6',
    accent: '#111111',
    mutedText: '#777777',
    titleFont: 'Helvetica-Bold',
    bodyFont: 'Helvetica',
    titleTracking: 2,
    weekdayBand: true,
    gridOutline: true,
    shadeWeekends: false,
    ruledCells: false,
  },
  {
    id: 'pastel',
    label: 'Pastel',
    keywords: ['pastel calendar', 'cute calendar', 'soft calendar'],
    page: '#fffefb',
    headerBg: '#e8e4f3',
    headerText: '#5b5177',
    weekdayBg: '#f3f0fa',
    weekdayText: '#7c709b',
    dayText: '#453f57',
    weekendText: '#a396c2',
    gridLine: '#e0daf0',
    ruleLine: '#f4f1fb',
    accent: '#9c8ac2',
    mutedText: '#9a92ad',
    titleFont: 'Helvetica',
    bodyFont: 'Helvetica',
    titleTracking: 3,
    weekdayBand: true,
    gridOutline: false,
    shadeWeekends: true,
    ruledCells: false,
  },
  {
    id: 'terracotta',
    label: 'Terracotta',
    keywords: ['terracotta calendar', 'rust calendar', 'warm calendar'],
    page: '#fffbf7',
    headerBg: '#e9d3c4',
    headerText: '#7a4632',
    weekdayBg: '#f4e4da',
    weekdayText: '#a06249',
    dayText: '#4d3327',
    weekendText: '#bf7f5f',
    gridLine: '#e3cbbb',
    ruleLine: '#f6e9e1',
    accent: '#b5643f',
    mutedText: '#a4877a',
    titleFont: 'Times-Roman',
    bodyFont: 'Helvetica',
    titleTracking: 4,
    weekdayBand: true,
    gridOutline: false,
    shadeWeekends: false,
    ruledCells: false,
  },
  {
    id: 'teacher-ruled',
    label: 'Teacher Ruled',
    keywords: ['teacher calendar', 'lesson planner', 'classroom calendar'],
    page: '#ffffff',
    headerBg: '#f0f4f8',
    headerText: '#28405a',
    weekdayBg: '#e2ebf3',
    weekdayText: '#3d5f80',
    dayText: '#22303f',
    weekendText: '#7f97ad',
    gridLine: '#b9cbdc',
    ruleLine: '#dfe8f0',
    accent: '#3d5f80',
    mutedText: '#7f97ad',
    titleFont: 'Helvetica-Bold',
    bodyFont: 'Helvetica',
    titleTracking: 1,
    weekdayBand: true,
    gridOutline: true,
    shadeWeekends: false,
    // Ruled cells make this the writing-space variant — a genuinely different
    // product, not a recolour.
    ruledCells: true,
  },
];

const THEME_INDEX = new Map(THEMES.map((t) => [t.id, t]));

export function themeById(id: string): Theme {
  const theme = THEME_INDEX.get(id);
  if (!theme) {
    throw new Error(
      `Unknown theme "${id}". Available: ${THEMES.map((t) => t.id).join(', ')}`,
    );
  }
  return theme;
}

export function themeIds(): string[] {
  return THEMES.map((t) => t.id);
}
