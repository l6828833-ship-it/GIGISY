import { CheckCircle2, ExternalLink, XCircle } from 'lucide-react';

interface Status {
  dryRun: boolean;
  publishState: string;
  maxListingsPerRun: number;
  copyProvider: string;
  imageModel: string;
  capabilities: Record<string, { ready: boolean; missing: string[] }>;
  connections: Array<{ connector: string; expiresAt: string; expired: boolean; scope: string | null }>;
}

const CAPABILITY_LABEL: Record<string, string> = {
  imageGeneration: 'Image generation (OpenAI gpt-image)',
  visionAnalysis: 'Competitor image analysis (OpenAI vision)',
  copywriting: 'Listing copywriting (GPT-4.1 / Claude)',
  canvaAutofill: 'Canva Connect Autofill',
  etsyPublishing: 'Etsy Open API v3 publishing',
};

async function loadStatus(): Promise<Status | null> {
  const base = process.env.API_PUBLIC_URL ?? 'http://localhost:4000';
  try {
    const res = await fetch(`${base}/api/status`, { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as Status;
  } catch {
    return null;
  }
}

export default async function SettingsPage() {
  const status = await loadStatus();
  if (!status) {
    return <div className="card text-sm text-muted-foreground">API unreachable.</div>;
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Credentials live in <code className="font-mono">.env</code> and are read at boot. OAuth
          connections are stored encrypted in Postgres.
        </p>
      </div>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Capabilities</h2>
        <ul className="space-y-2">
          {Object.entries(status.capabilities).map(([key, value]) => (
            <li key={key} className="card flex items-start gap-3">
              {value.ready ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
              ) : (
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
              )}
              <div>
                <p className="text-sm">{CAPABILITY_LABEL[key] ?? key}</p>
                {!value.ready ? (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Set {value.missing.map((m) => <code key={m} className="mr-1 font-mono">{m}</code>)} in .env
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">OAuth connections</h2>
        <p className="text-sm text-muted-foreground">
          Canva and Etsy both use the authorization-code flow with PKCE. Connecting opens the
          provider&apos;s consent screen and returns here.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          {(['canva', 'etsy'] as const).map((provider) => {
            const connection = status.connections.find((c) => c.connector === provider);
            return (
              <div key={provider} className="card space-y-3">
                <div className="flex items-center justify-between">
                  <p className="font-medium capitalize">{provider}</p>
                  {connection ? (
                    <span className={`badge ${connection.expired ? 'bg-warning/15 text-warning' : 'bg-success/15 text-success'}`}>
                      {connection.expired ? 'token expired' : 'connected'}
                    </span>
                  ) : (
                    <span className="badge bg-muted text-muted-foreground">not connected</span>
                  )}
                </div>
                {connection ? (
                  <p className="text-xs text-muted-foreground">
                    Access token expires {new Date(connection.expiresAt).toLocaleString()}.
                    {connection.expired
                      ? ' It will be refreshed automatically on the next request.'
                      : ''}
                  </p>
                ) : null}
                <a href={`/oauth/${provider}/start`} className="btn-outline w-fit">
                  {connection ? 'Reconnect' : 'Connect'} <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            );
          })}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-medium">Runtime configuration</h2>
        <dl className="card space-y-2 text-sm">
          <Row label="Dry run" value={status.dryRun ? 'on — nothing is written to Etsy' : 'off — listings go live'} />
          <Row label="Publish state" value={status.publishState} />
          <Row label="Max listings per run" value={String(status.maxListingsPerRun)} />
          <Row label="Image model" value={status.imageModel} />
          <Row label="Copy provider" value={status.copyProvider} />
        </dl>
      </section>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-mono text-xs">{value}</dd>
    </div>
  );
}
