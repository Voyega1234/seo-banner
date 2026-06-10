// SEO Banner generation + resize logic.
// Adapted faithfully from the Next.js routes:
//   app/api/seo-blog-banner/route.ts  (master generation: OpenAI gpt-image -> Gemini recompose 16:9)
//   app/api/seo-blog-banner/resize/route.ts  (Gemini recompose into derivative sizes)

import sharp from "sharp"

const GEMINI_IMAGE_MODEL =
  process.env.SEO_BLOG_BANNER_GEMINI_MODEL ||
  process.env.SEO_BLOG_BANNER_IMAGE_MODEL ||
  "gemini-3.1-flash-image-preview"
const GEMINI_RESIZE_MODEL =
  process.env.SEO_BLOG_BANNER_RESIZE_MODEL || GEMINI_IMAGE_MODEL
const GEMINI_IMAGE_SIZE = process.env.SEO_BLOG_BANNER_IMAGE_SIZE || "2K"
const GEMINI_RESIZE_IMAGE_SIZE = process.env.SEO_BLOG_BANNER_RESIZE_IMAGE_SIZE || "2K"
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.NEXT_PUBLIC_GEMINI_API_KEY

const OPENAI_IMAGE_MODEL = process.env.SEO_BLOG_BANNER_OPENAI_MODEL || "gpt-image-2"
const OPENAI_GENERATIONS_ENDPOINT = "https://api.openai.com/v1/images/generations"
const OPENAI_EDITS_ENDPOINT = "https://api.openai.com/v1/images/edits"
const OPENAI_LANDSCAPE_SIZE = "1536x1024"
const OPENBRAND_ENDPOINT = "https://openbrand.sh/api/extract"

export const MASTER_SIZE = { key: "master", label: "Master (16:9)", width: 1600, height: 900, aspectRatio: "16:9" }

export const TARGET_SIZES = {
  blog_card: { key: "blog_card", label: "Blog Card / Thumbnail", width: 800, height: 450, aspectRatio: "16:9" },
  featured_blog: { key: "featured_blog", label: "Featured Blog Image", width: 1200, height: 675, aspectRatio: "16:9" },
  social_share: { key: "social_share", label: "Social Share (OG)", width: 1200, height: 630, aspectRatio: "16:9" },
}

export function normalizeUrl(value) {
  if (typeof value !== "string") return ""
  const trimmed = value.trim()
  if (!trimmed) return ""
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function getMetaContent(html, name) {
  const pattern = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']+)["'][^>]*>`, "i")
  return html.match(pattern)?.[1]?.trim() || ""
}

async function fetchWebsiteContext(website) {
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8000)
    const response = await fetch(website, {
      signal: controller.signal,
      headers: { "User-Agent": "CreativeCompassBot/1.0" },
    })
    clearTimeout(timeout)
    if (!response.ok) return ""

    const html = await response.text()
    const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() || ""
    const description = getMetaContent(html, "description") || getMetaContent(html, "og:description")
    const siteName = getMetaContent(html, "og:site_name")
    const bodyText = stripHtml(html).slice(0, 1800)

    return [
      siteName ? `Site name: ${siteName}` : "",
      title ? `Page title: ${title}` : "",
      description ? `Meta description: ${description}` : "",
      bodyText ? `Visible website text sample: ${bodyText}` : "",
    ]
      .filter(Boolean)
      .join("\n")
  } catch (error) {
    console.warn("[seo-banner] Could not fetch website context:", error?.message || error)
    return ""
  }
}

function isRasterImageUrl(url) {
  return /\.(png|jpe?g|webp)(?:\?|#|$)/i.test(url)
}

function isLikelyFaviconLogo(logo) {
  const url = logo.url || ""
  const width = logo.resolution?.width || 0
  const height = logo.resolution?.height || 0
  return (
    /favicon|apple-touch-icon|cropped-favicon/i.test(`${logo.type || ""} ${url}`) ||
    (width > 0 && height > 0 && width <= 180 && height <= 180)
  )
}

function isLikelyFaviconUrl(url) {
  return /favicon|apple-touch-icon|cropped-favicon/i.test(url)
}

async function fetchImageAsBase64(url, fallbackMimeType = "image/png") {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 12000)
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) throw new Error(`Unable to fetch image from URL (${response.status})`)
    const arrayBuffer = await response.arrayBuffer()
    const contentType = response.headers.get("content-type")?.split(";")[0].trim() || fallbackMimeType
    return { base64: Buffer.from(arrayBuffer).toString("base64"), mimeType: contentType }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw new Error(`Timeout while downloading ${url}`)
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function fetchInputImagesAsBase64(urls) {
  const results = await Promise.allSettled(urls.map((imageUrl) => fetchImageAsBase64(imageUrl)))
  return results.flatMap((result, index) => {
    if (result.status === "fulfilled") return [result.value]
    console.warn("[seo-banner] Skipping unavailable input image:", urls[index], result.reason?.message || result.reason)
    return []
  })
}

function getGeminiImages(payload) {
  const parts = payload?.candidates?.flatMap((candidate) => candidate?.content?.parts || []) || []
  return parts
    .map((part) => ({
      data: part?.inlineData?.data || part?.inline_data?.data || "",
      mimeType: part?.inlineData?.mimeType || part?.inline_data?.mime_type || "image/png",
    }))
    .filter((part) => Boolean(part.data))
}

async function callGeminiImage(parts, { model = GEMINI_IMAGE_MODEL, aspectRatio = "16:9", imageSize = GEMINI_IMAGE_SIZE } = {}) {
  if (!GEMINI_API_KEY) throw new Error("Gemini API key not configured")

  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": GEMINI_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
        imageConfig: { aspectRatio, imageSize },
      },
    }),
  })

  const responseText = await response.text()
  let payload = null
  try {
    payload = responseText ? JSON.parse(responseText) : null
  } catch (error) {
    console.error("[seo-banner] Failed to parse Gemini response:", error, responseText)
    throw new Error("Invalid Gemini response")
  }
  if (!response.ok) throw new Error(payload?.error?.message || `Gemini request failed (${response.status})`)
  return payload
}

async function callOpenAiImage({ prompt, inputImages }) {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured")

  const endpoint = inputImages.length > 0 ? OPENAI_EDITS_ENDPOINT : OPENAI_GENERATIONS_ENDPOINT
  const payload = { model: OPENAI_IMAGE_MODEL, prompt, size: OPENAI_LANDSCAPE_SIZE }
  if (inputImages.length > 0) payload.images = inputImages.map((imageUrl) => ({ image_url: imageUrl }))

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })

  const rawText = await response.text()
  let openAiPayload = null
  try {
    openAiPayload = rawText ? JSON.parse(rawText) : null
  } catch (error) {
    console.error("[seo-banner] Failed to parse OpenAI response:", error, rawText)
    throw new Error("Invalid OpenAI response")
  }
  if (!response.ok) throw new Error(openAiPayload?.error?.message || `OpenAI image generation failed (${response.status})`)

  const imageBase64 = openAiPayload?.data?.[0]?.b64_json
  const mimeType = openAiPayload?.output_format ? `image/${openAiPayload.output_format}` : "image/png"
  if (!imageBase64) {
    console.error("[seo-banner] No image returned from OpenAI:", openAiPayload)
    throw new Error("OpenAI did not return an image")
  }
  return { imageBase64, mimeType }
}

async function resizeOpenAiMasterWithGemini({ imageBase64, mimeType }) {
  const resizePrompt = [
    "Resize and recompose this approved SEO blog banner into the final master format: 1600 x 900 px, 16:9.",
    "Use the provided image as the source of truth.",
    "Do not create a new concept. Do not change the art direction, brand identity, headline, sub-headline, logo, hero visual, color palette, or overall mood.",
    "Only adapt the composition so it becomes a clean 16:9 master banner with safe margins.",
    "Keep all important text, logo, product, face, and visual hook fully visible.",
    "Do not crop away important content.",
    "Do not add new text, fake buttons, badges, icons, prices, phone numbers, watermarks, or promotional copy.",
    "Return one final clean banner image only.",
  ].join("\n")

  const geminiPayload = await callGeminiImage(
    [{ text: resizePrompt }, { inlineData: { data: imageBase64, mimeType } }],
    { model: GEMINI_IMAGE_MODEL, aspectRatio: "16:9", imageSize: GEMINI_IMAGE_SIZE },
  )
  const images = getGeminiImages(geminiPayload)
  const resizedBase64 = images[0]?.data || ""
  const resizedMimeType = images[0]?.mimeType || "image/png"
  if (!resizedBase64) {
    console.error("[seo-banner] No master resize image returned from Gemini:", geminiPayload)
    throw new Error("Gemini did not return a resized master image")
  }
  return { imageBase64: resizedBase64, mimeType: resizedMimeType }
}

function selectOpenBrandLogo(logos) {
  const withUrl = logos.filter((logo) => {
    if (typeof logo.url !== "string" || logo.url.trim().length === 0) return false
    return !/^data:image\/svg\+xml,[^#?]*%3Csvg[^#?]*%3E%3C\/svg%3E$/i.test(logo.url)
  })
  const nonFavicon = withUrl.filter((logo) => !isLikelyFaviconLogo(logo))
  const raster = withUrl
    .filter((logo) => isRasterImageUrl(logo.url || ""))
    .sort(
      (a, b) =>
        (b.resolution?.width || 0) * (b.resolution?.height || 0) -
        (a.resolution?.width || 0) * (a.resolution?.height || 0),
    )
  const nonFaviconRaster = nonFavicon.find((logo) => isRasterImageUrl(logo.url || ""))
  const likelyLogo = nonFavicon.find((logo) => /logo|brandmark|wordmark/i.test(`${logo.type || ""} ${logo.url || ""}`))
  return nonFaviconRaster?.url || likelyLogo?.url || raster[0]?.url || nonFavicon[0]?.url || withUrl[0]?.url || ""
}

async function fetchOpenBrandAssets(website) {
  const apiKey = process.env.OPENBRAND_API
  if (!apiKey) {
    console.warn("[seo-banner] OPENBRAND_API is not configured")
    return null
  }
  try {
    const response = await fetch(`${OPENBRAND_ENDPOINT}?url=${encodeURIComponent(website)}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    const rawText = await response.text()
    let payload = null
    try {
      payload = rawText ? JSON.parse(rawText) : null
    } catch (error) {
      console.warn("[seo-banner] Failed to parse OpenBrand response:", error?.message || error)
      return null
    }
    if (!response.ok || !payload?.success) {
      console.warn("[seo-banner] OpenBrand request failed:", response.status, payload?.error || payload)
      return null
    }
    const data = payload.data || {}
    const logos = Array.isArray(data.logos) ? data.logos : []
    const colors = Array.isArray(data.colors) ? data.colors : []
    return {
      brandName: typeof data.brandName === "string" ? data.brandName : "",
      colors,
      logos,
      selectedLogoUrl: selectOpenBrandLogo(logos),
    }
  } catch (error) {
    console.warn("[seo-banner] Could not fetch OpenBrand assets:", error?.message || error)
    return null
  }
}

function buildPrompt({ website, headline, subHeadline, userBrief, websiteContext, openBrandAssets, hasLogo }) {
  const brandColors =
    openBrandAssets?.colors
      ?.map((color) => [color.usage, color.hex].filter(Boolean).join(": "))
      .filter(Boolean)
      .join(", ") || ""
  const brandName = openBrandAssets?.brandName || ""
  const brandDescription = websiteContext
  const topic = [headline, subHeadline, brandDescription].filter(Boolean).join(" / ")

  return [
    "Create one world-class 16:9 SEO blog banner key visual.",
    "The target quality is an absolute 10/10 top-tier commercial advertising banner. It must look highly converting, dynamic, and hyper-professional—similar to top campaigns from premium tech, fashion, or FMCG brands.",
    "",
    "[Brand Context]",
    `Brand: ${brandName || website}`,
    `Website: ${website}`,
    `Article Topic: ${topic || headline}`,
    `Headline: "${headline}"`,
    `Sub-headline: "${subHeadline || ""}"`,
    userBrief ? "[User Brief - Must Follow]" : "",
    userBrief || "",
    "",
    "[Creative Interpretation Rule - MUST FOLLOW FIRST]",
    "Before choosing any object or scene, interpret the exact Headline and Sub-headline. The visual idea must come from the meaning, tension, benefit, audience problem, or metaphor inside the copy.",
    "Do not default to obvious category clichés. For digital marketing, agency, SaaS, business, or analytics topics, do NOT automatically use a laptop, dashboard screen, charts, phone UI, office desk, or generic business people unless the headline/sub-headline or uploaded materials specifically require it.",
    "Choose a main visual hook that makes the article topic understandable and memorable within one second. The hero object can be symbolic, editorial, abstract, human, product-led, material-led, typography-led, or scene-led, but it must be justified by the copy and brand context.",
    "If the topic is strategic, growth, conversion, performance, creative, branding, or decision-making, translate that idea visually instead of showing a generic dashboard.",
    "",
    "[Reference & Material Integration Rule]",
    "No reference image is provided. Create a fitting visual direction from the headline, sub-headline, website context, brand colors, and user brief.",
    "No material images are provided. Do not invent specific proprietary products, dashboards, staff, offices, devices, or brand-owned places.",
    "",
    "[The Art Director's Mindset - MUST FOLLOW]",
    "Think like a Master Graphic Designer creating a highly layered, 2.5D spatial composition.",
    "Stop thinking of the canvas as a flat image. You must design with extreme depth utilizing distinct layers:",
    "Layer 1 (Deep Background): Textured or smooth gradient base.",
    "Layer 2 (Midground Shapes): Bold framing elements (e.g., 3D geometric cutouts, fluid blobs, or dynamic swooshes) serving as a stage for the main subject. Add realistic drop shadows to these shapes to make them pop.",
    "Layer 3 (Foreground Subject): The hero product, model, or symbolic object seamlessly integrated.",
    "Layer 4 (Floating Elements): Out-of-focus flying particles, leaves, UI elements, or splashes to break the frame and create extreme depth.",
    "",
    "[Visual Style & Framing Mechanism]",
    "Select ONE of the following highly professional layout styles that best fits the brand context:",
    "The Abstract Cutout (Fashion/Lifestyle): Use fluid, organic blob shapes or paper-cutout layers with crisp drop shadows framing the subject.",
    "The Geometric Color-Block (Modern/Retail): Use massive, sharp triangles, circles, or overlapping diamond grids with solid, high-contrast vibrant colors.",
    "The Tech Flow (Gadgets/Software): Use abstract system flow, data movement, modular structure, or interface-inspired graphic rhythm only when the copy calls for it. Avoid literal laptop/dashboard scenes unless explicitly relevant.",
    "The High-Energy Mixed Media (Sports/Food/Beverage): Combine hyper-realistic photography with hand-drawn scribbles, glowing neon typography, grunge textures, or dynamic splashes.",
    "",
    "[Color Palette & Lighting]",
    `Apply a highly controlled, striking color palette (3-4 colors max) derived from the brand. Brand colors: ${brandColors || "Not detected"}.`,
    "Use extreme contrast (e.g., vibrant warm subject against a deep, rich cool background).",
    "The lighting must perfectly match the vibe: soft studio lighting for fashion, high-contrast rim lighting for sports/tech, or vibrant sunny lighting for food/beverages.",
    "",
    "[Typography & Layout Integration]",
    "Write ONLY the provided Headline and Sub-headline unless the User Brief explicitly asks for additional on-image text.",
    "The Headline and Sub-headline must appear first and must be the only default copy system.",
    "Do not invent or add extra text such as feature bullets, icon labels, benefit rows, trust badges, certification claims, statistics, dates, prices, CTAs, captions, product claims, or service claims.",
    "Do not create rows of icons with explanatory labels unless the user explicitly provides those exact labels and asks to include them.",
    "Treat typography as a core graphic element.",
    "Ensure tight tracking and professional line height.",
    "Create a powerful lockup (e.g., Massive ultra-bold Headline paired with a clean, light tracking Sub-headline).",
    "Use strategic overlapping (e.g., have a small part of the main subject slightly overlap the text or the background shapes to create a 3D interplay).",
    "Leave massive, intentional White Space on either the left or right side of the canvas dedicated specifically for the typographic hierarchy.",
    "",
    hasLogo
      ? "Use the provided/detected logo. Preserve original shape, color, proportions, and spelling. Do not redesign."
      : "",
    "",
    "[Negative Constraints]",
    "No flat, boring layouts. No generic centered stock photos. No repeated cliché laptop/dashboard/charts for business or agency topics. No icon rows, no feature label strips, no fake claims, no certification badges, no invented UI text, no messy color vomits. No AI-plastic looking humans. Avoid cheap artificial glows unless it fits a neon aesthetic.",
  ]
    .filter(Boolean)
    .join("\n")
}

// Generate the 16:9 master: OpenAI gpt-image -> Gemini recompose to 1600x900.
export async function generateMaster({ website, headline, subHeadline, userBrief }) {
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not configured")
  if (!GEMINI_API_KEY) throw new Error("Gemini API key not configured (needed for master resize)")

  const websiteContext = await fetchWebsiteContext(website)
  const openBrandAssets = await fetchOpenBrandAssets(website)
  const openBrandLogoAsInput =
    openBrandAssets?.selectedLogoUrl && isRasterImageUrl(openBrandAssets.selectedLogoUrl)
      ? openBrandAssets.selectedLogoUrl
      : ""
  const inputImages = [openBrandLogoAsInput].filter(Boolean).filter((url) => !isLikelyFaviconUrl(url))

  const prompt = buildPrompt({
    website,
    headline,
    subHeadline,
    userBrief,
    websiteContext,
    openBrandAssets,
    hasLogo: Boolean(openBrandLogoAsInput),
  })

  console.log("[seo-banner] Generating master", {
    website,
    hasLogo: Boolean(openBrandLogoAsInput),
    detectedBrandName: openBrandAssets?.brandName || "",
  })

  const openAiImage = await callOpenAiImage({ prompt, inputImages })
  const resizedMaster = await resizeOpenAiMasterWithGemini(openAiImage)
  return { imageBase64: resizedMaster.imageBase64, mimeType: resizedMaster.mimeType, prompt }
}

function buildResizePrompt(target) {
  return [
    `Create one resized derivative of the approved SEO blog banner for: ${target.label}.`,
    `Final target export size: ${target.width} x ${target.height} px.`,
    "",
    "Use the provided master banner as the source of truth.",
    "Do not create a new concept. Do not redesign the brand system.",
    "Preserve the same headline, sub-headline, logo, brand identity, art direction, color palette, hero visual, and overall mood.",
    "Recompose only as needed so the banner works naturally for the target size.",
    "Keep every important visual element and all text inside safe margins.",
    "Do not crop away important text, logo, product, face, or key visual hook.",
    "Write no new text. Add no fake buttons, badges, icons, prices, phone numbers, or promotional copy.",
    "Return only one final clean banner image.",
  ].join("\n")
}

// Force an image to exact pixel dimensions. Gemini only returns ~2K 16:9, so we downscale/crop to
// the real target size (cover = clean downscale for 16:9 targets, minimal crop for the OG ratio).
export async function resizeToExact({ imageBase64, width, height }) {
  const buffer = Buffer.from(imageBase64, "base64")
  const out = await sharp(buffer)
    .resize(width, height, { fit: "cover", position: "centre" })
    .jpeg({ quality: 90 })
    .toBuffer()
  return { imageBase64: out.toString("base64"), mimeType: "image/jpeg" }
}

// Recompose the master into a derivative target size via Gemini.
export async function resizeMasterTo(target, master) {
  const geminiPayload = await callGeminiImage(
    [{ text: buildResizePrompt(target) }, { inlineData: { data: master.imageBase64, mimeType: master.mimeType } }],
    { model: GEMINI_RESIZE_MODEL, aspectRatio: target.aspectRatio, imageSize: GEMINI_RESIZE_IMAGE_SIZE },
  )
  const images = getGeminiImages(geminiPayload)
  const imageBase64 = images[0]?.data || ""
  const mimeType = images[0]?.mimeType || "image/png"
  if (!imageBase64) {
    console.error("[seo-banner] No image returned from Gemini resize:", geminiPayload)
    throw new Error(`Gemini did not return a resized image for ${target.key}`)
  }
  return { imageBase64, mimeType }
}
