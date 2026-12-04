import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The page's Content-Security-Policy, written into the built index.html.
//
// The Express server sends the same policy as a header, but in production the
// page itself may be served by the reverse proxy in front of it, and the
// security audit found the page arriving with no CSP at all (VAPT finding 7).
// A meta tag travels with the file whoever serves it. frame-ancestors cannot be
// set from a meta tag, so the header (and X-Frame-Options) still matter for
// clickjacking. No 'unsafe-inline' or 'unsafe-eval' (VAPT finding 9).
//
// Build only: the dev server injects inline scripts for hot reload.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

function cspMeta() {
  return {
    name: 'csp-meta',
    apply: 'build',
    transformIndexHtml: () => [
      {
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP },
        injectTo: 'head-prepend',
      },
    ],
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), cspMeta()],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:8102',
        changeOrigin: true,
      },
    },
  },
})
