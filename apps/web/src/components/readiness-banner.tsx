'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, ShieldCheck, TestTube2 } from 'lucide-react';
import { apiGet } from '@/lib/utils';

interface Status {
  dryRun: boolean;
  publishState: string;
  blockers: Array<{ capability: string; missing: string[] }>;
}

const LABELS: Record<string, string> = {
  imageGeneration: 'Image generation',
  visionAnalysis: 'Competitor image analysis',
  copywriting: 'Listing copywriting',
  canvaAutofill: 'Canva Autofill',
  etsyPublishing: 'Etsy publishing',
};

/**
 * Persistent banner for configuration state.
 *
 * A pipeline that reports "PARTIAL" because a key is missing is confusing unless
 * the missing key is visible at all times. This is also the only place that says
 * plainly whether the next run will touch a real Etsy shop.
 */
export function ReadinessBanner() {
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiGet<Status>('/status')
      .then((s) => !cancelled && setStatus(s))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, []);

  if (failed) {
    return (
      <Bar tone="danger" icon={<AlertTriangle className="h-4 w-4" />}>
        Cannot reach the API. Start it with <code className="font-mono">npm run dev:api</code>.
      </Bar>
    );
  }

  if (!status) return null;

  return (
    <>
      {status.dryRun ? (
        <Bar tone="info" icon={<TestTube2 className="h-4 w-4" />}>
          <strong>Dry run mode.</strong> Every stage executes except the Etsy write — nothing
          will appear in your shop. Set <code className="font-mono">DRY_RUN=false</code> and pass{' '}
          <code className="font-mono">dryRun: false</code> to publish for real.
        </Bar>
      ) : (
        <Bar tone="warning" icon={<AlertTriangle className="h-4 w-4" />}>
          <strong>Live mode.</strong> Runs will create real listings in your Etsy shop as{' '}
          <code className="font-mono">{status.publishState}</code>.
        </Bar>
      )}

      {status.blockers.length > 0 ? (
        <Bar tone="warning" icon={<AlertTriangle className="h-4 w-4" />}>
          <strong>{status.blockers.length} capability not configured.</strong> These stages will
          report <em>blocked</em> rather than failing:{' '}
          {status.blockers.map((b, i) => (
            <span key={b.capability}>
              {i > 0 ? ', ' : ''}
              {LABELS[b.capability] ?? b.capability} (needs {b.missing.join(', ')})
            </span>
          ))}
        </Bar>
      ) : (
        <Bar tone="success" icon={<ShieldCheck className="h-4 w-4" />}>
          All capabilities configured.
        </Bar>
      )}
    </>
  );
}

function Bar({
  tone,
  icon,
  children,
}: {
  tone: 'info' | 'warning' | 'danger' | 'success';
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  const tones = {
    info: 'border-info/40 bg-info/10 text-info',
    warning: 'border-warning/40 bg-warning/10 text-warning',
    danger: 'border-danger/40 bg-danger/10 text-danger',
    success: 'border-success/40 bg-success/10 text-success',
  } as const;

  return (
    <div className={`border-b ${tones[tone]}`}>
      <div className="mx-auto flex max-w-7xl items-start gap-2 px-6 py-2 text-sm">
        <span className="mt-0.5 shrink-0">{icon}</span>
        <p className="leading-relaxed">{children}</p>
      </div>
    </div>
  );
}
