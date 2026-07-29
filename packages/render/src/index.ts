/**
 * @artisan-forge/render — zero-dependency print-ready PDF generation.
 *
 * This package is what makes hundreds of products viable. Every other route to
 * a sellable calendar file either costs money per unit (AI generation) or
 * requires a plan tier most sellers do not have (Canva Brand Template
 * Autofill). Rendering vectors directly costs nothing and scales to whatever
 * the CPU will do.
 */

export {
  PAGE_SIZES,
  PdfDocument,
  Page,
  hex,
  measureText,
  type PaperSize,
  type RGB,
  type StandardFont,
  type TextAlign,
  type TextOptions,
} from './pdf.ts';

export {
  DAY_NAMES_LONG,
  DAY_NAMES_MIN,
  DAY_NAMES_SHORT,
  FIXED_HOLIDAYS_US,
  MONTH_NAMES,
  academicYearGrids,
  daysInMonth,
  firstWeekday,
  holidaysFor,
  isLeapYear,
  monthGrid,
  weekSpan,
  weekdayHeaders,
  yearGrids,
  yearLabel,
  yearWeeks,
  type MonthGrid,
  type WeekSpan,
  type WeekStart,
} from './calendar.ts';

export { THEMES, themeById, themeIds, type Theme } from './themes.ts';

export {
  linksForFiles,
  renderCoverSheet,
  type CoverSheetOptions,
  type CoverSheetResult,
  type TemplateLink,
} from './instructions.ts';

export {
  productLabel,
  render,
  renderListingFiles,
  type ProductType,
  type RenderOptions,
  type RenderResult,
} from './products.ts';

export {
  PRODUCT_SPECS,
  PRODUCT_TYPE_SPECS,
  THEME_SPECS,
  productSpec,
  type ProductSpec,
} from './specs.ts';
