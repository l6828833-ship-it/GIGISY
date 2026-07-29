import type { Metadata } from 'next';
import Link from 'next/link';
import { Flame } from 'lucide-react';
import './globals.css';
import { ReadinessBanner } from '@/components/readiness-banner';

export const metadata: Metadata = {
  title: 'Artisan Forge',
  description: 'AI-powered digital product automation factory for Etsy sellers.',
};

const NAV = [
  { href: '/', label: 'Overview' },
  { href: '/opportunities', label: 'Opportunities' },
  { href: '/plan', label: 'Plan a batch' },
  { href: '/runs', label: 'Pipeline' },
  { href: '/settings', label: 'Settings' },
] as const;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body>
        <div className="min-h-screen">
          <header className="sticky top-0 z-20 border-b border-border bg-background/85 backdrop-blur">
            <div className="mx-auto flex max-w-7xl items-center gap-6 px-6 py-3">
              <Link href="/" className="flex items-center gap-2 font-semibold">
                <Flame className="h-5 w-5 text-primary" />
                Artisan Forge
              </Link>
              <nav className="flex items-center gap-1 text-sm">
                {NAV.map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="rounded-md px-3 py-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    {item.label}
                  </Link>
                ))}
              </nav>
            </div>
          </header>

          {/* Surfaces missing credentials and DRY_RUN state on every page, because
              "why did nothing publish?" is the single most common question. */}
          <ReadinessBanner />

          <main className="mx-auto max-w-7xl px-6 py-8">{children}</main>
        </div>
      </body>
    </html>
  );
}
