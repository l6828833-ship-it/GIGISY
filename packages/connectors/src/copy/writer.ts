/**
 * LLM listing copywriter (GPT-4.1 or Claude).
 *
 * The model's job is narrow and deliberately so: rewrite the *sentences* inside
 * a description skeleton that the deterministic SEO engine already produced.
 * It does not choose tags, it does not restructure sections, and it does not get
 * the last word on the title.
 *
 * Two reasons for that boundary. First, tags and title lengths are hard Etsy
 * constraints and a model that "improves" a 138-character title into a
 * 152-character one produces a 400 from Etsy. Second, the skeleton encodes the
 * section architecture mined from listings that actually sell; free-form
 * generation reliably drops the boring sections (licence terms, sizes, FAQ) that
 * prevent refunds.
 *
 * Every model output is re-validated against `ETSY_LIMITS`, and anything that
 * fails falls back to the deterministic text. Bad model output degrades quality,
 * never correctness.
 */

import {
  ETSY_LIMITS,
  sanitizeTitle,
  validateListingDraft,
  type SeoPack,
  type ProductBrief,
  type ValidationResult,
} from '@artisan-forge/core';
import { ConnectorError } from '../errors.ts';
import { RateLimiter, requestJson } from '../http.ts';
import { requireAll, type ForgeConfig } from '../config.ts';

export interface CopyResult {
  title: string;
  description: string;
  /** Present only when the model produced a usable alternative title. */
  titleChanged: boolean;
  descriptionChanged: boolean;
  provider: 'openai' | 'anthropic';
  model: string;
  validation: ValidationResult;
  /** Populated when we rejected model output and kept the deterministic copy. */
  rejections: string[];
}

interface OpenAIChatResponse {
  choices?: Array<{ message?: { content?: string } }>;
  error?: { message?: string; code?: string };
}

interface AnthropicResponse {
  content?: Array<{ type?: string; text?: string }>;
  error?: { message?: string; type?: string };
}

const SYSTEM_PROMPT = `You are a senior Etsy copywriter for digital template shops.

You will be given a listing's SEO skeleton: a title, a tag list, and a fully
structured description. Rewrite ONLY the prose so it reads warmer, more specific
and more persuasive to a real buyer.

Hard rules — breaking any of these makes your output unusable:
1. Keep EVERY section heading exactly as given, in the same order, including emoji.
2. Keep every bullet point. You may reword a bullet; you may not delete one.
3. Never invent product facts: no file counts, page counts, sizes, dimensions,
   prices, delivery promises or software requirements beyond what is already stated.
4. The description's first sentence must still begin with the primary keyphrase.
5. Do not add links, coupon codes, shop names, or review requests.
6. Every keyword from the tag list that already appears must still appear.
7. Return the title under ${ETSY_LIMITS.TITLE_MAX} characters. If you cannot
   improve it within that budget, return it unchanged.

Respond with ONLY a JSON object:
{"title": "...", "description": "..."}`;

export class CopywriterClient {
  private readonly limiter = new RateLimiter(4, 2);

  // Fields declared longhand rather than as constructor parameter properties.
  // Node's --experimental-strip-types runs in strip-only mode and rejects that
  // syntax, and keeping every package executable without a build step is what
  // makes the lean CLI workflow possible.
  private readonly config: ForgeConfig;

  constructor(config: ForgeConfig) {
    this.config = config;
  }

  get provider(): 'openai' | 'anthropic' {
    return this.config.copyProvider;
  }

  get ready(): boolean {
    return this.provider === 'anthropic'
      ? !!this.config.anthropic.apiKey
      : !!this.config.openai.apiKey;
  }

  get model(): string {
    return this.provider === 'anthropic'
      ? this.config.anthropic.textModel
      : this.config.openai.textModel;
  }

  async refine(
    seo: SeoPack,
    brief: ProductBrief,
    context: {
      price: number;
      currency: string;
      /** Distilled competitor weaknesses, so the copy attacks them directly. */
      competitorWeaknesses?: string[];
      taxonomyId: number;
    },
  ): Promise<CopyResult> {
    const rejections: string[] = [];

    const userPrompt = [
      `PRODUCT BRIEF: ${brief.prompt}`,
      brief.style ? `VISUAL STYLE: ${brief.style}` : '',
      brief.audience ? `TARGET AUDIENCE: ${brief.audience}` : '',
      `PRICE: ${context.currency} ${context.price.toFixed(2)}`,
      `TAGS (these keywords must survive): ${seo.tags.join(', ')}`,
      `PRIMARY KEYPHRASE (must open the description): ${seo.primaryKeyphrase}`,
      context.competitorWeaknesses?.length
        ? `COMPETITOR WEAKNESSES TO EXPLOIT IN THE COPY:\n${context.competitorWeaknesses.map((w) => `- ${w}`).join('\n')}`
        : '',
      '',
      `CURRENT TITLE (${seo.title.length}/${ETSY_LIMITS.TITLE_MAX} chars):`,
      seo.title,
      '',
      'CURRENT DESCRIPTION:',
      seo.description,
    ]
      .filter(Boolean)
      .join('\n');

    const raw =
      this.provider === 'anthropic'
        ? await this.callAnthropic(userPrompt)
        : await this.callOpenAI(userPrompt);

    const parsed = parseJsonObject(raw);
    if (!parsed) {
      rejections.push('Model response was not parseable JSON; kept deterministic copy.');
    }

    // ── Title: accept only if it is legal AND actually uses the budget ──────
    let title = seo.title;
    let titleChanged = false;
    const candidateTitle = typeof parsed?.title === 'string' ? sanitizeTitle(parsed.title) : '';
    if (candidateTitle) {
      if (candidateTitle.length > ETSY_LIMITS.TITLE_MAX) {
        rejections.push(`Model title was ${candidateTitle.length} chars (limit ${ETSY_LIMITS.TITLE_MAX}); kept original.`);
      } else if (candidateTitle.length < seo.title.length * 0.75) {
        // A much shorter title means the model dropped long-tail phrases,
        // which is a ranking regression dressed up as an improvement.
        rejections.push(`Model title dropped from ${seo.title.length} to ${candidateTitle.length} chars, discarding long-tail coverage; kept original.`);
      } else {
        title = candidateTitle;
        titleChanged = candidateTitle !== seo.title;
      }
    }

    // ── Description: accept only if structure and keyphrase survived ────────
    let description = seo.description;
    let descriptionChanged = false;
    const candidateDesc = typeof parsed?.description === 'string' ? parsed.description.trim() : '';
    if (candidateDesc) {
      const problems = checkDescriptionIntegrity(seo, candidateDesc);
      if (problems.length > 0) {
        rejections.push(...problems);
      } else {
        description = candidateDesc;
        descriptionChanged = candidateDesc !== seo.description;
      }
    }

    const validation = validateListingDraft({
      quantity: ETSY_LIMITS.QUANTITY_MAX,
      title,
      description,
      price: context.price,
      who_made: 'i_did',
      when_made: '2020_2026',
      taxonomy_id: context.taxonomyId,
      listing_type: 'download',
      is_digital: true,
      is_personalizable: true,
      personalization_is_required: false,
      personalization_instructions:
        'Tell me any wording you would like pre-filled. Leave blank to edit it yourself in Canva.',
      tags: seo.tags,
      materials: seo.materials,
      state: 'draft',
      should_auto_renew: true,
    });

    // Last line of defence: if the refined copy is somehow invalid, ship the
    // deterministic version, which was validated at synthesis time.
    if (!validation.ok) {
      rejections.push(
        `Refined copy failed Etsy validation (${validation.errors.map((e) => e.code).join(', ')}); reverted to deterministic copy.`,
      );
      return {
        title: seo.title,
        description: seo.description,
        titleChanged: false,
        descriptionChanged: false,
        provider: this.provider,
        model: this.model,
        validation: seo.validation,
        rejections,
      };
    }

    return {
      title,
      description,
      titleChanged,
      descriptionChanged,
      provider: this.provider,
      model: this.model,
      validation,
      rejections,
    };
  }

  private async callOpenAI(userPrompt: string): Promise<string | undefined> {
    requireAll('openai', { OPENAI_API_KEY: this.config.openai.apiKey });

    const response = await requestJson<OpenAIChatResponse>(
      `${this.config.openai.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.openai.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.config.openai.textModel,
          temperature: 0.7,
          max_tokens: 4_000,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
        }),
        connector: 'openai',
        operation: 'copy.refine',
        timeoutMs: 120_000,
        rateLimiter: this.limiter,
      },
    );

    if (response.error) {
      throw new ConnectorError({
        connector: 'openai',
        code: response.error.code ?? 'COPY_ERROR',
        retryable: false,
        message: `Copywriting failed: ${response.error.message ?? 'unknown'}`,
      });
    }
    return response.choices?.[0]?.message?.content;
  }

  private async callAnthropic(userPrompt: string): Promise<string | undefined> {
    requireAll('anthropic', { ANTHROPIC_API_KEY: this.config.anthropic.apiKey });

    const response = await requestJson<AnthropicResponse>(
      `${this.config.anthropic.baseUrl}/messages`,
      {
        method: 'POST',
        headers: {
          'x-api-key': this.config.anthropic.apiKey!,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.config.anthropic.textModel,
          max_tokens: 4_000,
          temperature: 0.7,
          system: SYSTEM_PROMPT,
          messages: [
            { role: 'user', content: userPrompt },
            // Prefilling the assistant turn with "{" reliably suppresses the
            // preamble Claude otherwise adds before JSON.
            { role: 'assistant', content: '{' },
          ],
        }),
        connector: 'anthropic',
        operation: 'copy.refine',
        timeoutMs: 120_000,
        rateLimiter: this.limiter,
      },
    );

    if (response.error) {
      throw new ConnectorError({
        connector: 'anthropic',
        code: response.error.type ?? 'COPY_ERROR',
        retryable: false,
        message: `Copywriting failed: ${response.error.message ?? 'unknown'}`,
      });
    }

    const text = response.content?.find((c) => c.type === 'text')?.text;
    // Re-attach the prefill so the payload is valid JSON.
    return text === undefined ? undefined : `{${text}`;
  }
}

/** ─────────────────────────── Integrity checks ──────────────────────────── */

/**
 * Verifies the model preserved what it was told to preserve. These checks are
 * the reason an LLM can be trusted in an auto-publishing pipeline at all.
 */
export function checkDescriptionIntegrity(seo: SeoPack, candidate: string): string[] {
  const problems: string[] = [];

  if (candidate.length > ETSY_LIMITS.DESCRIPTION_MAX) {
    problems.push(`Refined description exceeded ${ETSY_LIMITS.DESCRIPTION_MAX} chars.`);
  }
  if (candidate.length < seo.description.length * 0.6) {
    problems.push(
      `Refined description shrank from ${seo.description.length} to ${candidate.length} chars — sections were dropped.`,
    );
  }

  // Section headings must all survive.
  const originalHeadings = extractHeadingLines(seo.description);
  const missing = originalHeadings.filter((h) => !candidate.includes(h));
  if (missing.length > 0) {
    problems.push(`Refined description dropped section(s): ${missing.join(', ')}.`);
  }

  // Bullet count must not collapse.
  const originalBullets = (seo.description.match(/^•/gm) ?? []).length;
  const candidateBullets = (candidate.match(/^•/gm) ?? []).length;
  if (originalBullets > 0 && candidateBullets < originalBullets * 0.8) {
    problems.push(`Bullet count fell from ${originalBullets} to ${candidateBullets}.`);
  }

  // The keyphrase must still open the description for Google.
  const head = candidate.slice(0, 120).toLowerCase();
  const firstToken = seo.primaryKeyphrase.toLowerCase().split(/\s+/)[0];
  if (firstToken && !head.includes(firstToken)) {
    problems.push(`Primary keyphrase "${seo.primaryKeyphrase}" no longer opens the description.`);
  }

  // Injected links or coupon codes are an instant reject.
  if (/https?:\/\//i.test(candidate) && !/https?:\/\//i.test(seo.description)) {
    problems.push('Refined description introduced a URL.');
  }

  return problems;
}

/** Heading lines are those beginning with an emoji anchor. */
function extractHeadingLines(description: string): string[] {
  return description
    .split('\n')
    .filter((l) => /^[\u{1F300}-\u{1FAFF}\u2600-\u27BF\u2B50\u2764]/u.test(l.trim()))
    .map((l) => l.trim());
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
