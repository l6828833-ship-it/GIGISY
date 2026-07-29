import { ScoreBar, TagClassBadge } from '@/components/score-bar';
import { formatCurrency, formatVolume } from '@/lib/utils';

interface Analysis {
  corpusSize: number;
  tags: Array<{
    tag: string; volume: number | null; corpusFrequency: number; efficiency: number;
    tagClass: string; untappedInTags: boolean;
  }>;
  scored: Array<{
    listingId: string; title: string; url?: string | null; shopName?: string | null;
    price?: number | null; estimatedSales?: number | null; favoritesCount?: number | null;
    scores: {
      demand: number; momentum: number; competition: number; competitiveGap: number;
      monetization: number; executionQuality: number; opportunity: number;
      confidence: number; rationale: string[];
    };
    weaknesses: Array<{ code: string; severity: string; detail: string; exploit: string }>;
  }>;
}

async function loadAnalysis(): Promise<Analysis | null> {
  const base = process.env.API_PUBLIC_URL ?? 'http://localhost:4000';
  try {
    const res = await fetch(`${base}/api/analysis`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ limit: 1000 }),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    return (await res.json()) as Analysis;
  } catch {
    return null;
  }
}

const SEVERITY_STYLE: Record<string, string> = {
  high: 'bg-danger/15 text-danger',
  medium: 'bg-warning/15 text-warning',
  low: 'bg-muted text-muted-foreground',
};

export default async function OpportunitiesPage() {
  const analysis = await loadAnalysis();

  if (!analysis || analysis.corpusSize === 0) {
    return (
      <div className="card text-sm text-muted-foreground">
        No competitor data yet. Ingest a scrape via{' '}
        <code className="font-mono">POST /api/competitors/ingest</code>.
      </div>
    );
  }

  const untapped = analysis.tags.filter((t) => t.untappedInTags).slice(0, 12);
  const gold = analysis.tags
    .filter((t) => t.tagClass === 'long-tail-gold' && t.volume !== null)
    .slice(0, 12);
  const avoid = analysis.tags
    .filter((t) => t.tagClass === 'saturated' || t.tagClass === 'head-term')
    .slice(0, 12);

  return (
    <div className="space-y-10">
      <div>
        <h1 className="text-2xl font-semibold">Opportunity explorer</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Every competitor scored on how much room they leave, plus the tag economics behind it.
        </p>
      </div>

      <section className="space-y-4">
        <h2 className="text-lg font-medium">Tag economics</h2>
        <p className="text-sm text-muted-foreground">
          Efficiency is reach you can realistically <em>convert</em>, not raw volume. A 28M-search
          head term scores low because a new listing cannot rank for it; a 900k long-tail scores
          high because it can.
        </p>
        <div className="grid gap-4 lg:grid-cols-3">
          <TagPanel title="Long-tail openings" tone="success" tags={gold} note="Real volume, low contestation — rankable on day one." />
          <TagPanel title="Untagged by competitors" tone="info" tags={untapped} note="Phrases in their copy that nobody has tagged. Free slots." />
          <TagPanel title="Avoid as primary targets" tone="danger" tags={avoid} note="Unwinnable without established shop authority." />
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-lg font-medium">Competitors, ranked by opportunity</h2>
        <div className="space-y-4">
          {analysis.scored.map((s) => (
            <article key={s.listingId} className="card space-y-4">
              <header className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <h3 className="font-medium leading-snug">
                    {s.url ? (
                      <a href={s.url} target="_blank" rel="noreferrer" className="hover:text-primary">
                        {s.title}
                      </a>
                    ) : (
                      s.title
                    )}
                  </h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {s.shopName} · {formatCurrency(s.price)} ·{' '}
                    {formatVolume(s.estimatedSales)} est. sales/mo ·{' '}
                    {formatVolume(s.favoritesCount)} favourites
                  </p>
                </div>
                <div className="text-right">
                  <p className="label">Opportunity</p>
                  <p className="text-2xl font-semibold tabular-nums">{s.scores.opportunity}</p>
                  <p className="text-xs text-muted-foreground">
                    {Math.round(s.scores.confidence * 100)}% signal coverage
                  </p>
                </div>
              </header>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <ScoreBar label="Demand" value={s.scores.demand} />
                <ScoreBar label="Momentum" value={s.scores.momentum} />
                <ScoreBar
                  label="Competition"
                  value={s.scores.competition}
                  invert
                  hint="Higher is harder to beat"
                />
                <ScoreBar label="Execution gap" value={s.scores.competitiveGap} hint="Room their sloppiness leaves" />
                <ScoreBar label="Their listing craft" value={s.scores.executionQuality} />
                <ScoreBar label="Monetisation" value={s.scores.monetization} />
              </div>

              {s.scores.rationale.length > 0 ? (
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {s.scores.rationale.map((r, i) => (
                    <li key={i}>· {r}</li>
                  ))}
                </ul>
              ) : null}

              {s.weaknesses.length > 0 ? (
                <details>
                  <summary className="label cursor-pointer select-none hover:text-foreground">
                    {s.weaknesses.length} exploitable weakness
                    {s.weaknesses.length === 1 ? '' : 'es'}
                  </summary>
                  <ul className="mt-2 space-y-2.5">
                    {s.weaknesses.map((w) => (
                      <li key={w.code} className="text-sm">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`badge ${SEVERITY_STYLE[w.severity] ?? ''}`}>
                            {w.severity}
                          </span>
                          <span className="text-muted-foreground">{w.detail}</span>
                        </div>
                        <p className="mt-0.5 pl-1 text-xs">→ {w.exploit}</p>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

function TagPanel({
  title,
  tone,
  tags,
  note,
}: {
  title: string;
  tone: 'success' | 'info' | 'danger';
  tags: Analysis['tags'];
  note: string;
}) {
  const border = {
    success: 'border-success/40',
    info: 'border-info/40',
    danger: 'border-danger/40',
  }[tone];

  return (
    <div className={`card ${border}`}>
      <p className="font-medium">{title}</p>
      <p className="mt-1 text-xs text-muted-foreground">{note}</p>
      <ul className="mt-3 space-y-1.5">
        {tags.length === 0 ? (
          <li className="text-xs text-muted-foreground">None detected.</li>
        ) : (
          tags.map((t) => (
            <li key={t.tag} className="flex items-baseline justify-between gap-2 text-sm">
              <code className="truncate font-mono text-xs">{t.tag}</code>
              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                {formatVolume(t.volume)} · eff {t.efficiency}
              </span>
            </li>
          ))
        )}
      </ul>
    </div>
  );
}
