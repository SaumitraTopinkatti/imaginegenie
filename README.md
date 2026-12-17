# imaginegenie

Vite + React image generation app with 8 OpenRouter image models (Seedream 5.0 Pro default, Seedream 5.5, Qwen Image 3 Pro, FLUX 3.1, Riverflow v2.6 Pro, Krea K3 Edit, Recraft V4.1 Flash V2, Muse Image 2).

## What it does

Single-user AI image studio: write a prompt, optionally attach reference images, generate, and keep results in a local encrypted library.

Features:

- Composer with model picker (attributed "Best for" helper per model), prompt, aspect ratio, resolution, quality (FLUX) and reference image inputs. Generate stays enabled while batches run (up to 3 concurrent, one status row with Cancel all); Clear waits until they finish (cross-tab fenced via Web Locks, with backup export/import gated the same way)
- Gallery with filters and cost tracking
- References library tab for reusable reference images
- Inpaint tab: pick a generation or reference, paint a red mask, describe the change ("replace this with a basketball") — the model edits only inside the mask and the unpainted area stays pixel-exact; optional extra reference images (upload, library, or paste, Seedream only) guide the edit
- Lightbox view for generated images (Inpaint results show no Retry: their saved prompt is the wrapped provider prompt, so Studio retry would bill a different image — they reopen in Inpaint instead)
- Custom dropdowns (keyboard-operable button + portalled listbox, desktop + mobile) with custom range/checkbox/details chrome and themed scrollbars that keep native scrolling
- Light / dark theme: header toggle cycles System → Light → Dark (on phones ≤460px it moves into the drawer foot; default follows the OS); the choice is stored in this browser under `imaginegenie-theme` (not secret)
- Encrypted IndexedDB store for generations and settings (key held in memory)
- Refresh restores per-tab drafts, settings, selections and scroll positions, including inpaint strokes and reference images. Drafts are encrypted locally; they are not included in library backups.
- API-key modal with a truthful Test (checks `GET /key`, shows the key label + remaining limit) and paste-tolerant input (`Bearer ` prefix, quotes, and stray whitespace are cleaned automatically)

Model notes: Krea K3 Edit is edit-only (needs a reference image); Recraft V4.1 Flash V2 is text-to-image only (no refs/resolution); FLUX 3.1 exposes Low/High quality; Riverflow caps requests at 4.5MB. "Best for" notes are attributed to OpenRouter/provider docs/community tests.

## Routes

Each section has its own URL (History API, no router library): `/` Studio,
`/references`, `/inpaint` (optional `?src=gen:<id>` / `?src=ref:<id>` deep
link that restores the source image after a refresh). Back/forward switch sections; unknown paths land on `/`.
Deploys need the SPA fallback in `public/_redirects` (`/* /index.html 200`).

## Setup

Prerequisites: Node.js 18+.

1. Copy the example env file and add your key:

   ```sh
   copy .env.example .env
   ```

   Required variable:

   ```text
   VITE_OPENROUTER_API_KEY=your-key-here
   ```

   Optional override (defaults to `https://openrouter.ai/api/v1`):

   ```text
   VITE_OPENROUTER_BASE=https://openrouter.ai/api/v1
   ```

2. Install and run:

   ```sh
   npm install
   npm run dev
   ```

## Security

Headers + CSP ship via `public/_headers` (Netlify, copied to `dist/` on build):

- Clickjacking: `X-Frame-Options: DENY` + `frame-ancestors 'none'`.
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
  restrictive `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin`.
- Enforcing CSP: scripts/styles/images self-only, fonts from Google Fonts,
  API calls to `https://openrouter.ai` only. If you set a custom
  `VITE_OPENROUTER_BASE`, add its origin to `connect-src` in `public/_headers`.
- `public/theme-init.js` sets the theme before first paint. It is a separate
  same-origin file on purpose, so the CSP needs no `unsafe-inline` or hashes.

Threat-model notes (honest limits):

- API key: held in tab memory (opt-in AES-GCM remembered copy in IndexedDB,
  decrypted only for viewing / Test / Generate). Any XSS that executes JS in
  the page can read it — no client-side storage survives that. A backend proxy
  holding the key is the only stronger isolation, deliberately not built.
- Local library: AES-GCM with a device-held key stored alongside the data.
  Protection against casual inspection only (e.g. glancing at DevTools), not
  against anyone with profile/filesystem access. If encryption can't start,
  the app shows a banner and refuses to save or generate — new data is never
  silently downgraded.
- UI drafts use the same device key in a separate IndexedDB database. They
  can remain after a tab closes or the library is cleared, and are not part
  of library backups. Clearing site data removes them. Browsers without Web
  Locks may create another encrypted draft copy on each refresh.
- Backups ("Back up library") are passphrase-protected: the device key is
  wrapped with a key derived from your passphrase (PBKDF2-SHA256, 600k
  iterations, random salt) and embedded in the file, so the backup restores on
  any browser with the passphrase. Keep the passphrase — it can't be
  recovered. Backups made before this change have no wrapped key and restore
  only on the browser that created them (the restore dialog says so).

## Scripts
- `npm run dev` — start Vite dev server
- `npm run build` — typecheck (`tsc --noEmit`) and build to `dist/`
- `npm run preview` — preview the production build
- `npm run a11y` — accessibility gate (run after `npm run build`; exits non-zero on serious/critical findings only)
- `npm run a11y:scan` — accessibility scan only, expects a preview server already running (see `scripts/README.md`)
- `npm run lint:a11y` — jsx-a11y static lint over `src/` (zero warnings)
- `npm run a11y:all` — run-before-merge: `lint:a11y` → `build` → `a11y` → `e2e:build` → `e2e:a11y`
- `npm run e2e` — full Playwright suite: prod `build` + mock `e2e:build` + all projects (zero-cost, offline — no real OpenRouter calls)
- `npm run e2e:a11y` — a11y state + emulation suites (light) + dark / dark-mobile state suites; merges into `a11y/axe-results.json` (light) and `a11y/axe-results-dark.json` (dark, contrast enforced)
- `npm run e2e:keyboard` — dialog/keyboard contracts only
- `npm run mock:api` — standalone loopback mock API (manual poking)
- `npm run typecheck:e2e` — `tsc` over `src/` + `e2e/` (mock drift guard)

E2E harness details (ports, mock store/API contract, adding states/scenarios): see `e2e/README.md`.

## poc.mjs usage

Standalone Node proof-of-concept for the OpenRouter Images API (no build step).

Set env first (`OPENROUTER_API_KEY` or `openrouter_api_key`):

```sh
node poc.mjs endpoints
node poc.mjs text
node poc.mjs ref --image <path-or-url>
node poc.mjs limit-test
```

- `endpoints` inspects model endpoint pricing and supported parameters.
- `text` generates from a text prompt, saves `output-text.png`.
- `ref` generates with one reference image, saves `output-ref.png`.
- `limit-test` posts 15 dummy references to confirm the API limit behavior.

Generated `output-*.png` files are git-ignored test artifacts.
