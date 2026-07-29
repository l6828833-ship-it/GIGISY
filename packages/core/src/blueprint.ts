/**
 * Blueprint + batch planning.
 *
 * A blueprint is a complete, deterministic work order: exactly which images to
 * generate, which Canva fields to fill, what the Etsy payload will be. Nothing
 * downstream needs to make a creative decision, which is what makes the
 * pipeline resumable — a failed Canva export can be retried from the same
 * blueprint hours later and produce an identical result.
 *
 * The batch planner exists because "make me 10 products" is a portfolio
 * problem, not ten independent problems. Ten near-identical calendar listings
 * cannibalise each other's ranking; ten listings spread across the corpus's
 * real niches do not.
 */

import type {
  BatchPlan,
  CanvaAutofillSpec,
  CorpusReport,
  EtsyListingDraft,
  ImageSpec,
  NicheCluster,
  ProductBlueprint,
  ProductBrief,
  ScoredListing,
  SeoPack,
  VisualReport,
} from './types.ts';
import { hash32, round } from './util/stats.ts';
import { contentTokens, similarity, titleCaseWords } from './util/text.ts';
import { STYLE_VOCAB } from './util/vocab.ts';
import { ETSY_LIMITS } from './etsy/constraints.ts';
import { synthesizeSeo } from './seo/synthesize.ts';

/** ─────────────────────────── Image specs ───────────────────────────────── */

export interface ImagePlanContext {
  brief: ProductBrief;
  seo: SeoPack;
  visual?: VisualReport | null;
}

/**
 * Ten specs — one per Etsy image slot. Most competitors publish 5-11 (scrapes
 * over-count), so filling all ten is a measurable, cheap edge.
 *
 * Text that must render legibly goes in `overlayText`. gpt-image models render
 * short text reliably and long text poorly, so anything beyond a few words is
 * left to the Canva stage instead of being baked into the generation prompt.
 */
export function planImages(ctx: ImagePlanContext): ImageSpec[] {
  const subject = titleCaseWords(ctx.seo.primaryKeyphrase);
  const style = ctx.brief.style?.trim() || detectStyleFromText(ctx.brief.prompt) || 'clean modern minimalist';
  const artDirection = ctx.visual?.artDirection
    ? ` Art direction distilled from the top-performing competitors: ${ctx.visual.artDirection}`
    : '';
  const palette = ctx.visual?.recommendedPalette?.length
    ? ` Use this palette: ${ctx.visual.recommendedPalette.join(', ')}.`
    : '';

  const base =
    `Product listing image for a printable digital ${subject}. Style: ${style}. ` +
    `Crisp, high-resolution, professional Etsy product photography aesthetic, ` +
    `bright even lighting, no watermark, no logo, no lorem ipsum, ` +
    `no misspelled text.${palette}${artDirection}`;

  const specs: Array<Omit<ImageSpec, 'slot'>> = [
    {
      role: 'hero',
      prompt: `${base} Straight-on hero shot of the ${subject} filling the frame on a soft neutral background with a subtle shadow. Composition must read clearly as a thumbnail at 300x300 pixels.`,
      size: '1024x1024',
      quality: 'high',
      background: 'opaque',
      overlayText: shortOverlay(subject),
    },
    {
      role: 'mockup',
      prompt: `${base} Lifestyle flat-lay: the printed ${subject} on a light oak desk with a ceramic mug, a pen and a small trailing plant. Shot slightly from above.`,
      size: '1536x1024',
      quality: 'high',
      background: 'opaque',
    },
    {
      role: 'mockup',
      prompt: `${base} The ${subject} in a thin natural-wood frame on a warm white wall, styled interior photograph, soft daylight from the left.`,
      size: '1024x1536',
      quality: 'high',
      background: 'opaque',
    },
    {
      role: 'detail',
      prompt: `${base} Tight macro crop showing the typography and layout detail on textured matte paper, shallow depth of field.`,
      size: '1024x1024',
      quality: 'medium',
      background: 'opaque',
    },
    {
      role: 'variant',
      prompt: `${base} A neat 2x2 grid presenting four colourway variations of the same ${subject} design on a pale background.`,
      size: '1024x1024',
      quality: 'medium',
      background: 'opaque',
    },
    {
      role: 'mockup',
      prompt: `${base} A pair of hands holding the printed ${subject}, softly blurred bright home interior behind, showing real-world scale.`,
      size: '1024x1024',
      quality: 'medium',
      background: 'opaque',
    },
    {
      role: 'detail',
      prompt: `${base} A clean "what you get" presentation: several printed sheets fanned out in a tidy overlapping stack on a plain background, generous empty margin at the top for a text overlay added later.`,
      size: '1024x1024',
      quality: 'medium',
      background: 'opaque',
    },
    {
      role: 'instructions',
      prompt: `${base} A simple three-step visual guide graphic with three numbered panels and generous empty space for captions added later. Flat vector illustration, muted palette, no text.`,
      size: '1024x1024',
      quality: 'medium',
      background: 'opaque',
      overlayText: 'DOWNLOAD → EDIT → PRINT',
    },
    {
      role: 'variant',
      prompt: `${base} Side-by-side presentation of the same ${subject} in a full-colour version and a printer-friendly black-and-white version.`,
      size: '1536x1024',
      quality: 'medium',
      background: 'opaque',
    },
    {
      role: 'detail',
      prompt: `${base} A minimal size-comparison diagram showing a US Letter sheet beside an A4 sheet, flat vector style, plenty of empty space for dimension labels added later. No text.`,
      size: '1024x1024',
      quality: 'low',
      background: 'opaque',
      overlayText: 'US LETTER + A4',
    },
  ];

  return specs
    .slice(0, ETSY_LIMITS.IMAGES_MAX)
    .map((s, i) => ({ ...s, slot: i + 1 }));
}

/** gpt-image renders short strings reliably; keep overlays under ~24 chars. */
function shortOverlay(subject: string): string | undefined {
  const words = subject.split(/\s+/);
  const short = words.slice(0, 3).join(' ');
  return short.length <= 24 ? short : undefined;
}

export function detectStyleFromText(text: string): string | null {
  const lower = text.toLowerCase();
  const found = STYLE_VOCAB.filter((s) => lower.includes(s));
  return found.length ? found.slice(0, 2).join(' ') : null;
}

/** ─────────────────────────── Canva Autofill spec ───────────────────────── */

/**
 * Canva Autofill matches on the *field names defined inside the Brand
 * Template*, so these keys are a contract with the template, not free-form.
 * Rename a field in Canva and this map must change with it.
 */
export const CANVA_TEXT_FIELDS = {
  headline: 'headline',
  subheadline: 'subheadline',
  year: 'year',
  detail: 'detail',
  footer: 'footer',
} as const;

export const CANVA_IMAGE_FIELDS = ['hero_image', 'background_image'] as const;

export function planCanva(
  seo: SeoPack,
  brief: ProductBrief,
  brandTemplateId: string,
): ProductBlueprint['canva'] {
  const year = extractYear(seo.title) ?? extractYear(brief.prompt) ?? '';
  return {
    brandTemplateId,
    exportFormat: 'pdf',
    textData: {
      [CANVA_TEXT_FIELDS.headline]: titleCaseWords(seo.primaryKeyphrase),
      [CANVA_TEXT_FIELDS.subheadline]: seo.secondaryKeyphrases[0]
        ? titleCaseWords(seo.secondaryKeyphrases[0])
        : 'Editable Canva Template',
      [CANVA_TEXT_FIELDS.year]: year,
      [CANVA_TEXT_FIELDS.detail]: 'US Letter + A4 · Instant Download',
      [CANVA_TEXT_FIELDS.footer]: 'Editable in Canva · Personal Use',
    },
    imageFields: [...CANVA_IMAGE_FIELDS],
  };
}

/** Merges uploaded Canva asset ids into a ready-to-send Autofill dataset. */
export function resolveCanvaAutofill(
  canva: ProductBlueprint['canva'],
  assetIdsByField: Record<string, string>,
): CanvaAutofillSpec {
  const data: CanvaAutofillSpec['data'] = {};
  for (const [name, text] of Object.entries(canva.textData)) {
    if (text) data[name] = { type: 'text', text };
  }
  for (const field of canva.imageFields) {
    const assetId = assetIdsByField[field];
    if (assetId) data[field] = { type: 'image', asset_id: assetId };
  }
  return { brandTemplateId: canva.brandTemplateId, data, exportFormat: canva.exportFormat };
}

function extractYear(text: string): string | null {
  const m = text.match(/\b(20\d{2})(?:\s*[-–/]\s*(20\d{2}))?\b/);
  if (!m) return null;
  return m[2] ? `${m[1]}-${m[2]}` : m[1]!;
}

/** ─────────────────────────── Etsy draft ────────────────────────────────── */

export interface EtsyDraftOptions {
  taxonomyId: number;
  state: 'draft' | 'active';
  isPersonalizable?: boolean;
  shopSectionId?: number;
}

export function buildEtsyDraft(
  seo: SeoPack,
  price: number,
  opts: EtsyDraftOptions,
): EtsyListingDraft {
  const isPersonalizable = opts.isPersonalizable ?? true;
  return {
    quantity: ETSY_LIMITS.QUANTITY_MAX,
    title: seo.title,
    description: seo.description,
    price: round(price, 2),
    who_made: 'i_did',
    when_made: '2020_2026',
    taxonomy_id: opts.taxonomyId,
    listing_type: 'download',
    is_digital: true,
    is_personalizable: isPersonalizable,
    personalization_is_required: false,
    personalization_instructions: isPersonalizable
      ? 'Tell me any wording you would like pre-filled (name, dates, school or business name). Leave blank to edit it yourself in Canva.'
      : undefined,
    personalization_char_count_max: isPersonalizable ? 256 : undefined,
    tags: seo.tags,
    materials: seo.materials,
    state: opts.state,
    shop_section_id: opts.shopSectionId,
    should_auto_renew: true,
  };
}

/** ─────────────────────────── Single blueprint ──────────────────────────── */

export interface BlueprintOptions {
  brief: ProductBrief;
  corpus: CorpusReport;
  cluster?: NicheCluster | null;
  visual?: VisualReport | null;
  brandTemplateId: string;
  taxonomyId: number;
  state: 'draft' | 'active';
  currency?: string;
}

export function buildBlueprint(opts: BlueprintOptions): ProductBlueprint {
  const cluster = opts.cluster ?? opts.corpus.clusters[0] ?? null;
  const band = cluster?.priceBand ?? opts.corpus.priceBand;
  const price = opts.brief.priceOverride ?? band.recommended;
  const compareAtPrice = Math.max(price, band.recommendedCompareAt);

  const seo = synthesizeSeo({
    brief: opts.brief,
    corpus: opts.corpus,
    cluster,
    price,
    compareAtPrice,
    currency: opts.currency ?? 'USD',
    isPersonalizable: true,
  });

  const images = planImages({ brief: opts.brief, seo, visual: opts.visual });
  const canva = planCanva(seo, opts.brief, opts.brandTemplateId);
  const etsy = buildEtsyDraft(seo, price, {
    taxonomyId: opts.taxonomyId,
    state: opts.state,
    isPersonalizable: true,
  });

  return {
    // Stable across runs: same brief + cluster + title => same id, so a retry
    // never creates a duplicate Etsy listing.
    blueprintId: `bp_${hash32(`${opts.brief.prompt}|${cluster?.id ?? 'none'}|${seo.title}`)}`,
    brief: opts.brief,
    clusterId: cluster?.id ?? null,
    clusterLabel: cluster?.label ?? null,
    seo,
    price,
    compareAtPrice,
    currency: opts.currency ?? 'USD',
    images,
    canva,
    etsy,
    projectedOpportunity: cluster?.meanOpportunity ?? 0,
    targets: selectTargets(opts.corpus, cluster),
  };
}

function selectTargets(
  corpus: CorpusReport,
  cluster: NicheCluster | null,
): ProductBlueprint['targets'] {
  const pool: ScoredListing[] = cluster
    ? corpus.scored.filter((s) => cluster.listingIds.includes(s.listing.listingId))
    : corpus.scored;

  return pool.slice(0, 3).map((s) => {
    const top = s.weaknesses[0];
    return {
      listingId: s.listing.listingId,
      title: s.listing.title,
      reason: top
        ? `${top.detail} ${top.exploit}`
        : `Opportunity ${s.scores.opportunity}/100 with a ${s.scores.competitiveGap}/100 execution gap.`,
    };
  });
}

/** ─────────────────────────── Batch planner ─────────────────────────────── */

export interface BatchPlanOptions {
  /** How many listings the user asked for. */
  count: number;
  corpus: CorpusReport;
  /** Optional seed brief. When absent, briefs are inferred per cluster. */
  brief?: Partial<ProductBrief> & { prompt?: string };
  visual?: VisualReport | null;
  brandTemplateId: string;
  taxonomyId: number;
  state: 'draft' | 'active';
  currency?: string;
  /** Reject a blueprint whose title is this similar to an accepted one. */
  maxTitleSimilarity?: number;
}

/**
 * Allocates the requested product count across the corpus's niches in
 * proportion to opportunity, then differentiates within each niche by visual
 * style so the resulting listings do not compete with one another.
 */
export function planBatch(opts: BatchPlanOptions): BatchPlan {
  const warnings: string[] = [];
  const requested = Math.max(1, Math.floor(opts.count));
  const maxSim = opts.maxTitleSimilarity ?? 0.82;

  const clusters = opts.corpus.clusters.length
    ? opts.corpus.clusters
    : ([null] as unknown as NicheCluster[]);

  if (opts.corpus.corpusSize < 5) {
    warnings.push(
      `Corpus has only ${opts.corpus.corpusSize} listing(s). Scores and niche clustering are indicative at best — feed in 25+ competitors for planning you can rely on.`,
    );
  }

  // ── Proportional allocation, largest-remainder, min one slot per cluster ─
  const weights = clusters.map((c) => Math.max(1, c?.meanOpportunity ?? 1));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => (w / totalWeight) * requested);
  const slots = raw.map((r) => Math.floor(r));
  let remaining = requested - slots.reduce((a, b) => a + b, 0);
  const remainderOrder = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac);
  for (const { i } of remainderOrder) {
    if (remaining <= 0) break;
    slots[i] = (slots[i] ?? 0) + 1;
    remaining--;
  }
  // Never let a real niche receive zero if we have the budget for it.
  for (let i = 0; i < slots.length && requested >= clusters.length; i++) {
    if ((slots[i] ?? 0) === 0) {
      slots[i] = 1;
      const donor = slots.indexOf(Math.max(...slots));
      if (donor >= 0 && (slots[donor] ?? 0) > 1) slots[donor] = (slots[donor] ?? 1) - 1;
    }
  }

  const styleAngles = deriveStyleAngles(opts.corpus);
  const blueprints: ProductBlueprint[] = [];
  const allocation: BatchPlan['allocation'] = [];

  clusters.forEach((cluster, ci) => {
    const n = slots[ci] ?? 0;
    if (n <= 0) return;

    allocation.push({
      clusterId: cluster?.id ?? 'default',
      clusterLabel: cluster?.label ?? 'Whole corpus',
      slots: n,
      reason: cluster
        ? `Opportunity ${cluster.meanOpportunity}/100 across ${cluster.size} tracked listing(s), ~$${cluster.totalEstimatedMonthlyRevenue}/mo revenue in view.`
        : 'No distinct niches detected; planning against the whole corpus.',
    });

    for (let k = 0; k < n; k++) {
      const style = styleAngles[(ci + k) % styleAngles.length] ?? 'clean minimalist';
      const prompt =
        opts.brief?.prompt?.trim() ||
        inferPromptForCluster(cluster, style);

      // The style angle travels in `style`, never appended to `prompt`. Folding
      // it into the prompt text leaks internal planning metadata into mined
      // n-grams, which is how "minimalist variation" ends up as a live Etsy tag.
      const brief: ProductBrief = {
        prompt,
        niche: opts.brief?.niche ?? cluster?.label,
        style: opts.brief?.style ?? style,
        audience: opts.brief?.audience,
        priceOverride: opts.brief?.priceOverride,
      };

      const bp = buildBlueprint({
        brief,
        corpus: opts.corpus,
        cluster,
        visual: opts.visual,
        brandTemplateId: opts.brandTemplateId,
        taxonomyId: opts.taxonomyId,
        state: opts.state,
        currency: opts.currency,
      });

      // Cannibalisation guard: two of our own listings competing for the same
      // query is strictly worse than one listing with the traffic consolidated.
      const clash = blueprints.find((b) => similarity(b.seo.title, bp.seo.title) >= maxSim);
      if (clash) {
        warnings.push(
          `Skipped a "${style}" variation in "${cluster?.label ?? 'corpus'}": its title was ${Math.round(similarity(clash.seo.title, bp.seo.title) * 100)}% similar to "${clash.seo.title.slice(0, 60)}…" and the two would cannibalise each other.`,
        );
        continue;
      }
      if (!bp.seo.validation.ok) {
        warnings.push(
          `Blueprint ${bp.blueprintId} failed Etsy pre-flight validation and was excluded: ` +
          bp.seo.validation.errors.map((e) => `${e.field}: ${e.message}`).join('; '),
        );
        continue;
      }
      blueprints.push(bp);
    }
  });

  if (blueprints.length < requested) {
    warnings.push(
      `Requested ${requested} products but produced ${blueprints.length}. The corpus does not contain enough distinct angles to fill the rest without self-competition. Add more competitor data or lower the count.`,
    );
  }

  return {
    requestedCount: requested,
    plannedCount: blueprints.length,
    blueprints,
    allocation,
    warnings,
    corpusReport: opts.corpus,
  };
}

/** Style angles actually present in the corpus, padded with safe defaults. */
export function deriveStyleAngles(corpus: CorpusReport): string[] {
  const haystack = [
    ...corpus.tags.map((t) => t.tag),
    ...corpus.scored.map((s) => s.listing.title ?? ''),
  ]
    .join(' ')
    .toLowerCase();

  const found = STYLE_VOCAB.filter((s) => haystack.includes(s));
  const defaults = ['minimalist', 'watercolor floral', 'boho neutral', 'modern bold', 'elegant script'];
  const merged: string[] = [];
  for (const s of [...found, ...defaults]) {
    if (!merged.includes(s)) merged.push(s);
  }
  return merged;
}

function inferPromptForCluster(cluster: NicheCluster | null, style: string): string {
  if (!cluster) return `${style} printable digital template`;
  const words = cluster.signature.slice(0, 4).join(' ');
  const topTag = cluster.topTags[0] ?? '';
  const seed = [words, topTag].filter(Boolean).join(' ');
  const tokens = contentTokens(seed).slice(0, 6).join(' ');
  return `${style} ${tokens}`.trim();
}
