/**
 * @artisan-forge/imaging — listing images without an image bill.
 *
 * Seven of Etsy's ten image slots are pure geometry and are produced here for
 * nothing. The three that need a photographic scene consume a *shared* plate,
 * generated once for the whole catalogue rather than once per listing.
 *
 * Zero runtime dependencies: PNG compression is `node:zlib`, and text is drawn
 * with a built-in stroke font rather than a font library.
 */

export {
  COLOR_TYPE,
  crc32,
  decodePng,
  encodePng,
  pngSize,
  type EncodeOptions,
  type RasterData,
} from './png.ts';

export {
  Canvas,
  parseColor,
  type Gradient,
  type RGBA,
} from './raster.ts';

export {
  glyphCount,
  isFullySupported,
  measureText,
  textMetrics,
  textPolylines,
  unsupportedCharacters,
  type DrawTextOptions,
  type Glyph,
  type PathCommand,
  type TextMetrics,
} from './font.ts';

export { drawParagraph, drawText, drawTextCentered } from './draw.ts';

export {
  ETSY_CROP_RATIOS,
  SAFE_FRACTION,
  annotateCropGuides,
  applyCrop,
  checkCropSafety,
  cropRect,
  measureInk,
  safeZone,
  type CropSafetyReport,
  type InkCoverage,
  type SafeZone,
} from './safe-zone.ts';

export {
  pageDimensions,
  renderMonthPage,
  renderRepresentativePage,
  renderUndatedPage,
  type PageRenderOptions,
} from './page.ts';

export {
  DEFAULT_PLACEMENTS,
  SCENE_PLATE_PROMPTS,
  SLOT_PLAN,
  generateSlots,
  renderColourVsMono,
  renderColourways,
  renderHero,
  renderInstructions,
  renderScene,
  renderSizeChart,
  renderTypographyDetail,
  renderWhatYouGet,
  slotCostSummary,
  type GeneratedSlot,
  type GenerateSlotsResult,
  type PlatePlacement,
  type SlotContext,
  type SlotCost,
  type SlotRole,
  type SlotSpec,
} from './slots.ts';
