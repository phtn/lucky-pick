import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rsbuild/core'
import { pluginTailwindcss } from '@rsbuild/plugin-tailwindcss'
import { beastOctane } from 'beast-tsrx/rsbuild'
import { beastDevtools } from '@beastjs/devtools/rsbuild'

export default defineConfig({
  source: { entry: { index: './src/main.ts' } },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  html: {
    template: './index.html',
    templateParameters: {
      siteOrigin: new URL(process.env.PUBLIC_SITE_URL || 'https://lucky-pick.phtn458.workers.dev').origin,
      pageTitle: 'Lucky Pick 3 | Philippine Lotto Simulator and Results',
      pageDescription:
        'Pick numbers for five Philippine lotto games, simulate a draw, and compare your picks with past PCSO results from Lotto 6/42 to Ultra Lotto 6/58.',
      imageAlt: 'Lucky Pick 3 logo on a swirling lime green background'
    }
  },
  server: {
    proxy: {
      // Asgard's API lives in the Worker, which this dev server is not. Without
      // this, `/api/asgard/*` falls through to the SPA fallback and the console
      // reads a page where it expects a session. `bun run dev` starts the Worker
      // alongside this server so there is always something on the other end;
      // `bun run dev:web` is this server alone, and then every `/api` route 404s.
      '/api/asgard': {
        target: 'http://127.0.0.1:8787',
        // The Worker decides whether a request is Asgard's by its Host header,
        // so the original host has to survive the hop.
        changeOrigin: false
      },
      // The TRON node host and API key are the Worker's, so the balance read is
      // the Worker's too — and it needs the same hop in dev.
      '/api/trx': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false
      }
    }
  },
  plugins: [
    pluginTailwindcss(),
    beastOctane({ octane: { profile: process.env.NODE_ENV !== 'production' } }),
    beastDevtools()
  ]
})
