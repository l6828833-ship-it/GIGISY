/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The dashboard imports the intelligence engine directly so the planner
  // preview can run server-side without a round trip to the API.
  transpilePackages: ['@artisan-forge/core'],
  experimental: {
    typedRoutes: true,
  },
  images: {
    remotePatterns: [
      // Competitor thumbnails in the opportunity explorer come from Etsy's CDN.
      { protocol: 'https', hostname: 'i.etsystatic.com' },
    ],
  },
  async rewrites() {
    const api = process.env.API_PUBLIC_URL ?? 'http://localhost:4000';
    return [
      // Proxying keeps the browser same-origin, so SSE needs no CORS handling
      // and the API can stay unexposed in production.
      { source: '/api/forge/:path*', destination: `${api}/api/:path*` },
      { source: '/oauth/:path*', destination: `${api}/oauth/:path*` },
    ];
  },
};

export default nextConfig;
