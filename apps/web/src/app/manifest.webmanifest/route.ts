import type { MetadataRoute } from 'next';

/**
 * Web app manifest. Colors follow the theme: layout.tsx links `/manifest.webmanifest?theme=dark` when the
 * `theme` cookie is dark (nginx strips cookies for this public URL, hence the query parameter).
 * Chrome on Android paints the launch screen with background_color and the system navigation bar
 * of the installed app with the manifest colors (the page cannot change it at runtime),
 * so a white manifest gave a white bottom bar under the dark app. Chrome picks up the new colors on its
 * next WebAPK update check (about once a day on launch); a home-screen shortcut needs re-adding.
 */
export const dynamic = 'force-dynamic';

export function GET(req: Request) {
  const dark = new URL(req.url).searchParams.get('theme') === 'dark';
  const color = dark ? '#0a0a0a' : '#ffffff';
  const manifest: MetadataRoute.Manifest = {
    id: '/',
    name: 'mcc agents',
    short_name: 'agents',
    description: 'Claude Code, Codex, Antigravity и OpenCode на сервере mcc',
    lang: 'ru',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: color,
    theme_color: color,
    icons: [
      { src: '/app-icon/192?v=2', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/app-icon/512?v=2', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/app-icon/maskable?v=2', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/apple-icon', sizes: '180x180', type: 'image/png' },
    ],
  };
  return new Response(JSON.stringify(manifest), {
    headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
}
