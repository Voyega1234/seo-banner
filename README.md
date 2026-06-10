# SEO Banner Service

Standalone HTTP API that generates SEO blog banners and stores them in Supabase. Extracted from the
Creative Compass app (`app/api/seo-blog-banner` + `/resize`) so it can be deployed independently to
Google Cloud Run.

Pipeline: **OpenAI gpt-image** (generate) → **Gemini** (recompose to a clean 16:9 master) → **sharp**
(resize/crop to the exact target pixel dimensions). For "all" mode, Gemini recomposes the master into
each derivative and sharp forces the exact size. Brand context is enriched from the website (HTML
scrape) and OpenBrand (logo + colors).

## API

### `POST /generate`
```json
{
  "website_url": "https://convertcake.com",
  "headline": "ทำไมต้อง Convert Cake",
  "subheadline": "เพิ่มยอดขายโดยไม่ต้องเพิ่มงบ",   // optional
  "prompt": "editorial, clean, premium",            // optional (creative direction)
  "mode": "single"                                   // "single" (default) | "all"
}
```

- `single` → returns the **16:9 master** (1600×900) only.
- `all` → returns master + **Blog Card** 800×450 + **Featured Blog** 1200×675 + **Social Share (OG)** 1200×630.

### Response
```json
{
  "success": true,
  "mode": "all",
  "run_id": "1718000000000-ab12cd34",
  "images": [
    { "key": "master", "label": "Master (16:9)", "width": 1600, "height": 900, "url": "https://...supabase.../seo-banner/<run_id>/master.png" },
    { "key": "blog_card", "label": "Blog Card / Thumbnail", "width": 800, "height": 450, "url": "..." },
    { "key": "featured_blog", "label": "Featured Blog Image", "width": 1200, "height": 675, "url": "..." },
    { "key": "social_share", "label": "Social Share (OG)", "width": 1200, "height": 630, "url": "..." }
  ]
}
```

### `GET /health` → `{ "ok": true }`

## Run locally
```bash
cd seo-banner-service
npm install
cp .env.example .env   # fill in real keys
npm run dev            # node --env-file=.env src/server.mjs

curl localhost:8080/health
curl -X POST localhost:8080/generate -H 'Content-Type: application/json' \
  -d '{"website_url":"https://convertcake.com","headline":"ทำไมต้อง Convert Cake","mode":"single"}'
```

## Docker
```bash
docker build -t seo-banner-service .
docker run -p 8080:8080 --env-file .env seo-banner-service
```

## Deploy to Cloud Run
`mode: "all"` can take several minutes (1 generation + up to 4 Gemini calls), so raise the timeout and memory:
```bash
gcloud run deploy seo-banner-service \
  --source . \
  --region asia-southeast1 \
  --allow-unauthenticated \
  --timeout 600 \
  --memory 1Gi \
  --set-env-vars OPENAI_API_KEY=...,GEMINI_API_KEY=...,OPENBRAND_API=...,SUPABASE_URL=...,SUPABASE_KEY=...,SUPABASE_STORAGE_BUCKET=ads-creative-image
```
(For real secrets prefer `--set-secrets` with Secret Manager instead of `--set-env-vars`.)

## Notes
- Each output is forced to its **exact pixel size** with `sharp` (`fit: cover`): 16:9 targets are a clean
  downscale; the OG 1200×630 ratio is center-cropped minimally from the recomposed 16:9.
- `sharp` ships native binaries that work on `node:20-slim`; no extra system packages needed.
- `OPENBRAND_API` is optional; without it the banner is still generated from website scrape + copy.
