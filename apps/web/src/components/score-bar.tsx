import { cn, scoreBg } from '@/lib/utils';

/**
 * A 0-100 score bar.
 *
 * `invert` exists for `competition`, where a high number is bad news. Rendering
 * it in the same green as a high opportunity score would silently invert the
 * meaning of the whole dashboard.
 */
export function ScoreBar({
  label,
  value,
  hint,
  invert = false,
}: {
  label: string;
  value: number;
  hint?: string;
  invert?: boolean;
}) {
  const displayed = Math.max(0, Math.min(100, value));
  const colorBasis = invert ? 100 - displayed : displayed;

  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="label">{label}</span>
        <span className="font-mono text-sm tabular-nums">{displayed.toFixed(1)}</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full transition-all', scoreBg(colorBasis))}
          style={{ width: `${displayed}%` }}
        />
      </div>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function StatTile({
  label,
  value,
  sub,
}: {
  label: string;
  value: React.ReactNode;
  sub?: string;
}) {
  return (
    <div className="card">
      <p className="label">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      {sub ? <p className="mt-1 text-xs text-muted-foreground">{sub}</p> : null}
    </div>
  );
}

const TAG_CLASS_STYLE: Record<string, string> = {
  'long-tail-gold': 'bg-success/15 text-success',
  'mid-tail': 'bg-info/15 text-info',
  'head-term': 'bg-warning/15 text-warning',
  saturated: 'bg-danger/15 text-danger',
  'dead-weight': 'bg-muted text-muted-foreground',
};

export function TagClassBadge({ tagClass }: { tagClass: string }) {
  return (
    <span className={cn('badge', TAG_CLASS_STYLE[tagClass] ?? 'bg-muted text-muted-foreground')}>
      {tagClass}
    </span>
  );
}
