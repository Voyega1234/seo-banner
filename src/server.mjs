import { randomUUID } from "node:crypto"

import express from "express"

import { generateMaster, normalizeUrl, resizeMasterTo, resizeToExact, MASTER_SIZE, TARGET_SIZES } from "./seo-banner.mjs"
import { isSupabaseConfigured, uploadBase64Image } from "./supabase.mjs"

const app = express()
app.use(express.json({ limit: "10mb" }))

app.get("/health", (_req, res) => {
  res.json({ ok: true })
})

async function handleGenerate(req, res) {
  const startedAt = Date.now()
  try {
    const body = req.body || {}
    const website = normalizeUrl(body.website_url)
    const headline = typeof body.headline === "string" ? body.headline.trim() : ""
    const subHeadline = typeof body.subheadline === "string" ? body.subheadline.trim() : ""
    const userBrief = typeof body.prompt === "string" ? body.prompt.trim() : ""
    const mode = body.mode === "all" ? "all" : "single"

    if (!website) {
      return res.status(400).json({ success: false, error: "website_url is required" })
    }
    if (!headline) {
      return res.status(400).json({ success: false, error: "headline is required" })
    }
    if (!isSupabaseConfigured()) {
      return res.status(500).json({ success: false, error: "Supabase is not configured (SUPABASE_URL / SUPABASE_KEY)" })
    }

    const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`

    // 1) Generate the full-res master (Gemini ~2K 16:9). Keep it as the source for derivatives.
    const masterFull = await generateMaster({ website, headline, subHeadline, userBrief })
    const master = await resizeToExact({
      imageBase64: masterFull.imageBase64,
      width: MASTER_SIZE.width,
      height: MASTER_SIZE.height,
    })

    // 2) For "all", recompose each derivative from the full-res master (parallel), then force exact px.
    const derivativeTargets = mode === "all" ? Object.values(TARGET_SIZES) : []
    const derivatives = await Promise.all(
      derivativeTargets.map(async (target) => {
        const recomposed = await resizeMasterTo(target, masterFull)
        const exact = await resizeToExact({
          imageBase64: recomposed.imageBase64,
          width: target.width,
          height: target.height,
        })
        return { target, image: exact }
      }),
    )

    // 3) Upload everything to Supabase (in parallel) and collect public URLs.
    const uploads = [
      { size: MASTER_SIZE, image: master },
      ...derivatives.map(({ target, image }) => ({ size: target, image })),
    ]
    const images = await Promise.all(
      uploads.map(async ({ size, image }) => {
        const url = await uploadBase64Image({
          base64: image.imageBase64,
          mimeType: image.mimeType,
          key: size.key,
          runId,
        })
        return { key: size.key, label: size.label, width: size.width, height: size.height, url }
      }),
    )

    console.log(`[seo-banner] Completed ${mode} (${images.length} images) in ${Date.now() - startedAt}ms`)
    return res.json({ success: true, mode, run_id: runId, images })
  } catch (error) {
    console.error("[seo-banner] Generation failed:", error)
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : "Failed to generate SEO banner",
    })
  }
}

app.post("/generate", handleGenerate)
app.post("/", handleGenerate)

const port = Number(process.env.PORT) || 8080
app.listen(port, () => {
  console.log(`[seo-banner] Service listening on :${port}`)
})
