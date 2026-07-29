'use client';

import { useState } from 'react';
import { AlertTriangle, Check, Loader2, Play, X } from 'lucide-react';
import { PipelineMonitor } from '@/components/pipeline-monitor';
import { TagClassBadge } from '@/components/score-bar';
import { apiPost, formatCurrency, formatVolume } from '@/lib/utils';

interface Preview {
  requestedCount: number;
  plannedCount: number;
  allocation: Array<{ clusterLabel: string; slots: number; reason: string }>;
  warnings: string[];
  blueprints: Array<{
    blueprintId: string;
    clusterLabel: string | null;
    brief: { prompt: string; style?: string };
    price: number;
    compareAtPrice: number;
    currency: string;
    projectedOpportunity: number;
    seo: {
      title: string;
      titleLength: number;
      primaryKeyphrase: string;
      tags: string[];
      tagRationale: Array<{ tag: string; tagClass: string; reason: string }>;
      materials: string[];
      description: string;
      metaSnippet: string;
      addressedSearchVolume: number;
      validation: {
        ok: boolean;
        errors: Array<{ field: string; message: string }>;
        warnings: Array<{ field: string; message: string }>;
      };
    };
    images: Array<{ slot: number; role: string; prompt: string; size: string; quality: string }>;
    targets: Array<{ listingId: string; title: string; reason: string }>;
  }>;
}

/**
 * The batch planner.
 *
 * Preview and execute are deliberately separate actions. Preview runs the entire
 * intelligence and SEO pipeline with no external calls and no cost, so the exact
 * titles, all 13 tags, the full description and every image prompt are
 * inspectable *before* anything is spent or published.
 */
export default function PlanPage() {
  const [count, setCount] = useState(3);
  const [prompt, setPrompt] = useState('');
  const [style, setStyle] = useState('');
  const [audience, setAudience] = useState('');

  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [batchId, setBatchId] = useState<string | null>(null);
  const [publishForReal, setPublishForReal] = useState(false);
  const [executing, setExecuting] = useState(false);

  async function runPreview() {
    setLoading(true);
    setError(null);
    setPreview(null);
    try {
      setPreview(
        await apiPost<Preview>('/plan/preview', {
          count,
          prompt: prompt.trim() || undefined,
          style: style.trim() || undefined,
          audience: audience.trim() || undefined,
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function execute() {
    setExecuting(true);
    setError(null);
    try {
      const result = await apiPost<{ batchId: string }>('/plan/execute', {
        count,
        prompt: prompt.trim() || undefined,
        style: style.trim() || undefined,
        audience: audience.trim() || undefined,
        dryRun: !publishForReal,
      });
      setBatchId(result.batchId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExecuting(false);
    }
  }

  if (batchId) {
    return (
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold">Pipeline running</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {publishForReal
                ? 'Live run — listings will be created in your Etsy shop.'
                : 'Dry run — every stage executes except the Etsy write.'}
            </p>
          </div>
          <button onClick={() => setBatchId(null)} className="btn-outline">
            Plan another
          </button>
        </div>
        <PipelineMonitor batchId={batchId} />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold">Plan a batch</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Choose how many products you want. The planner spreads them across the niches it found so
          your own listings do not compete with each other.
        </p>
      </div>

      <div className="card space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="space-y-1.5">
            <span className="label">How many products</span>
            <input
              type="number"
              min={1}
              max={20}
              value={count}
              onChange={(e) => setCount(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
              className="input"
            />
          </label>
          <label className="space-y-1.5">
            <span className="label">Visual style (optional)</span>
            <input
              value={style}
              onChange={(e) => setStyle(e.target.value)}
              placeholder="watercolour floral"
              className="input"
            />
          </label>
        </div>

        <label className="block space-y-1.5">
          <span className="label">Product description (optional)</span>
          <input
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="2026 minimalist calendar with watercolour floral cover"
            className="input"
          />
          <span className="text-xs text-muted-foreground">
            Leave blank to let the planner infer a product per niche from the competitor data.
          </span>
        </label>

        <label className="block space-y-1.5">
          <span className="label">Target audience (optional)</span>
          <input
            value={audience}
            onChange={(e) => setAudience(e.target.value)}
            placeholder="teachers and PTA organisers"
            className="input"
          />
        </label>

        <div className="flex flex-wrap items-center gap-3 pt-2">
          <button onClick={runPreview} disabled={loading} className="btn-primary">
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            Preview plan (free)
          </button>
          {preview ? (
            <>
              <button onClick={execute} disabled={executing} className="btn-outline">
                {executing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                Run pipeline
              </button>
              <label className="flex items-center gap-2 text-sm text-muted-foreground">
                <input
                  type="checkbox"
                  checked={publishForReal}
                  onChange={(e) => setPublishForReal(e.target.checked)}
                  className="h-4 w-4 accent-[hsl(var(--primary))]"
                />
                Publish to Etsy for real
              </label>
            </>
          ) : null}
        </div>

        {error ? (
          <p className="flex items-start gap-2 rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            {error}
          </p>
        ) : null}
      </div>

      {preview ? <PreviewResult preview={preview} /> : null}
    </div>
  );
}

function PreviewResult({ preview }: { preview: Preview }) {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
        <span>
          <strong>{preview.plannedCount}</strong> of {preview.requestedCount} requested products
          planned
        </span>
        {preview.allocation.map((a) => (
          <span key={a.clusterLabel} className="text-muted-foreground">
            {a.slots} × {a.clusterLabel}
          </span>
        ))}
      </div>

      {preview.warnings.length > 0 ? (
        <div className="card space-y-2 border-warning/40 bg-warning/5">
          <p className="flex items-center gap-2 text-sm font-medium text-warning">
            <AlertTriangle className="h-4 w-4" /> Planner warnings
          </p>
          <ul className="space-y-1 text-sm text-muted-foreground">
            {preview.warnings.map((w, i) => (
              <li key={i}>· {w}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {preview.blueprints.map((bp, index) => (
        <article key={bp.blueprintId} className="card space-y-5">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="label">
                Product {index + 1} · {bp.clusterLabel ?? 'whole corpus'}
                {bp.brief.style ? ` · ${bp.brief.style}` : ''}
              </p>
              <h3 className="mt-1 text-base font-medium leading-snug">{bp.seo.title}</h3>
            </div>
            <div className="text-right">
              <p className="text-lg font-semibold">{formatCurrency(bp.price, bp.currency)}</p>
              <p className="text-xs text-muted-foreground line-through">
                {formatCurrency(bp.compareAtPrice, bp.currency)}
              </p>
            </div>
          </header>

          <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
            <span>
              Title {bp.seo.titleLength}/140 chars
            </span>
            <span>Primary keyphrase: &ldquo;{bp.seo.primaryKeyphrase}&rdquo;</span>
            <span>
              Tags address {formatVolume(bp.seo.addressedSearchVolume)} searches/mo
            </span>
            <span>Projected opportunity {bp.projectedOpportunity}/100</span>
          </div>

          <div
            className={`flex items-center gap-2 rounded-md border p-2.5 text-sm ${
              bp.seo.validation.ok
                ? 'border-success/40 bg-success/10 text-success'
                : 'border-danger/40 bg-danger/10 text-danger'
            }`}
          >
            {bp.seo.validation.ok ? <Check className="h-4 w-4" /> : <X className="h-4 w-4" />}
            {bp.seo.validation.ok
              ? 'Passes Etsy pre-flight validation'
              : bp.seo.validation.errors.map((e) => `${e.field}: ${e.message}`).join('; ')}
          </div>

          <section>
            <p className="label mb-2">All 13 tags, with reasoning</p>
            <ul className="space-y-1.5">
              {bp.seo.tagRationale.map((r) => (
                <li key={r.tag} className="flex flex-wrap items-baseline gap-2 text-sm">
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{r.tag}</code>
                  <TagClassBadge tagClass={r.tagClass} />
                  <span className="text-xs text-muted-foreground">{r.reason}</span>
                </li>
              ))}
            </ul>
          </section>

          <details className="group">
            <summary className="label cursor-pointer select-none hover:text-foreground">
              Description ({bp.seo.description.length} chars) — click to expand
            </summary>
            <pre className="mt-2 max-h-96 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted p-4 text-xs leading-relaxed">
              {bp.seo.description}
            </pre>
          </details>

          <details>
            <summary className="label cursor-pointer select-none hover:text-foreground">
              {bp.images.length} image generation prompts
            </summary>
            <ol className="mt-2 space-y-2">
              {bp.images.map((img) => (
                <li key={img.slot} className="text-xs">
                  <span className="font-mono text-muted-foreground">
                    {String(img.slot).padStart(2, '0')} · {img.role} · {img.size} · {img.quality}
                  </span>
                  <p className="mt-0.5 text-muted-foreground">{img.prompt}</p>
                </li>
              ))}
            </ol>
          </details>

          <details>
            <summary className="label cursor-pointer select-none hover:text-foreground">
              Competitors this is designed to beat
            </summary>
            <ul className="mt-2 space-y-2 text-xs">
              {bp.targets.map((t) => (
                <li key={t.listingId}>
                  <a
                    href={`https://www.etsy.com/listing/${t.listingId}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-info hover:underline"
                  >
                    {t.title.slice(0, 80)}
                  </a>
                  <p className="mt-0.5 text-muted-foreground">{t.reason}</p>
                </li>
              ))}
            </ul>
          </details>
        </article>
      ))}
    </div>
  );
}
