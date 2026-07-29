import Link from 'next/link';
import { ArrowRight, Database, Sparkles } from 'lucide-react';
import { StatTile } from '@/components/score-bar';
import { API_BASE, formatCurrency } from '@/lib/utils';

interface Analysis {
  corpusSize: number;
  digitalShare: number;
  benchmarks: {
    medianTitleLength: number;
    medianTagCount: number;
    medianImageCount: number;
    medianEstimatedSales: number;
    starSellerShare: number;
    onSaleShare: number;
  };
  priceBand: { median: number; recommended: number; recommendedCompareAt: number; reasoning: string };
  clusters: Array<{ id: string; label: string; size: number; meanOpportunity: number; totalEstimatedMonthlyRevenue: number }>;
  insights: string[];
  dataGaps: string[];
}

// Server-rendered so the first paint already has data. `no-store` because the
// corpus changes whenever a scrape is ingested.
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

export default async function OverviewPage() {
  const analysis = await loadAnalysis();

  if (!analysis || analysis.corpusSize === 0) {
    return <EmptyState reachable={analysis !== null} />;
  }

  const { benchmarks: b, priceBand } = analysis;

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold">Market overview</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {analysis.corpusSize} competitor listings analysed ·{' '}
          {Math.round(analysis.digitalShare * 100)}% digital products
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          label="Median title length"
          value={`${b.medianTitleLength}/140`}
          sub={`${140 - b.medianTitleLength} characters of long-tail reach left unused`}
        />
        <StatTile label="Median tags used" value={`${b.medianTagCount}/13`} />
        <StatTile label="Median images" value={`${b.medianImageCount}/10`} />
        <StatTile
          label="Recommended launch price"
          value={formatCurrency(priceBand.recommended)}
          sub={`compare-at ${formatCurrency(priceBand.recommendedCompareAt)} · corpus median ${formatCurrency(priceBand.median)}`}
        />
      </div>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">What the data says</h2>
        <ul className="space-y-2">
          {analysis.insights.map((insight, i) => (
            <li key={i} className="card flex gap-3 text-sm leading-relaxed">
              <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <span>{insight}</span>
            </li>
          ))}
        </ul>
      </section>

      {analysis.clusters.length > 0 ? (
        <section className="space-y-3">
          <h2 className="text-lg font-medium">Niches detected</h2>
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {analysis.clusters.map((c) => (
              <div key={c.id} className="card">
                <p className="font-medium">{c.label}</p>
                <dl className="mt-3 space-y-1 text-sm text-muted-foreground">
                  <div className="flex justify-between">
                    <dt>Opportunity</dt>
                    <dd className="font-mono tabular-nums text-foreground">{c.meanOpportunity}/100</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Listings tracked</dt>
                    <dd className="font-mono tabular-nums">{c.size}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt>Revenue in view</dt>
                    <dd className="font-mono tabular-nums">
                      {formatCurrency(c.totalEstimatedMonthlyRevenue)}/mo
                    </dd>
                  </div>
                </dl>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {analysis.dataGaps.length > 0 ? (
        <section className="space-y-3">
          <h2 className="text-lg font-medium">What would sharpen this</h2>
          <ul className="card space-y-2 text-sm text-muted-foreground">
            {analysis.dataGaps.map((gap, i) => (
              <li key={i}>· {gap}</li>
            ))}
          </ul>
        </section>
      ) : null}

      <Link href="/plan" className="btn-primary w-fit">
        Plan a batch <ArrowRight className="h-4 w-4" />
      </Link>
    </div>
  );
}

function EmptyState({ reachable }: { reachable: boolean }) {
  return (
    <div className="card mx-auto max-w-2xl space-y-4 text-sm">
      <div className="flex items-center gap-2 text-base font-medium">
        <Database className="h-5 w-5 text-primary" />
        {reachable ? 'No competitor data yet' : 'API unreachable'}
      </div>

      {reachable ? (
        <>
          <p className="text-muted-foreground">
            Artisan Forge works backwards from real competitors: it scores their listings, mines
            their tags and copy, and builds products designed to beat specific weaknesses. So the
            first step is loading a scrape.
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-4 font-mono text-xs">
{`curl -X POST ${API_BASE}/competitors/ingest \\
  -H 'Content-Type: application/json' \\
  -d '{"listings": [ ...your scraped Etsy rows... ]}'`}
          </pre>
          <p className="text-muted-foreground">
            Or try the bundled sample without a server:
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-4 font-mono text-xs">
{`npm run analyze -- data/samples/competitors.sample.json
npm run plan -- --count 3 --prompt "2026 minimalist calendar"`}
          </pre>
        </>
      ) : (
        <>
          <p className="text-muted-foreground">Start the backend, then reload:</p>
          <pre className="overflow-x-auto rounded-md bg-muted p-4 font-mono text-xs">
{`npm run infra:up
npm run db:push
npm run dev:api
npm run dev:worker`}
          </pre>
        </>
      )}
    </div>
  );
}
