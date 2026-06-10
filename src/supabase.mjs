// Upload a base64 image to Supabase Storage via the REST API (no supabase-js dependency).
// Pattern adapted from text-to-image-code/src/supabase.mjs.

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
const SUPABASE_KEY =
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
const BUCKET = process.env.SUPABASE_STORAGE_BUCKET || "ads-creative-image"
const FOLDER_PREFIX = (process.env.SUPABASE_STORAGE_PREFIX || "seo-banner").replace(/^\/|\/$/g, "")

const EXTENSION_BY_MIME_TYPE = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
}

export function isSupabaseConfigured() {
  return Boolean(SUPABASE_URL && SUPABASE_KEY)
}

// Uploads one image; returns the public URL. `runId` groups a request's images in one folder.
export async function uploadBase64Image({ base64, mimeType, key, runId }) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw new Error("Supabase is not configured (set SUPABASE_URL and SUPABASE_KEY)")
  }

  const normalizedMime = (mimeType || "image/png").split(";")[0].trim()
  const extension = EXTENSION_BY_MIME_TYPE[normalizedMime.toLowerCase()] || "png"
  const objectPath = `${FOLDER_PREFIX}/${runId}/${key}.${extension}`
  const buffer = Buffer.from(base64, "base64")

  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${objectPath}`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": normalizedMime,
      "x-upsert": "true",
    },
    body: buffer,
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Supabase upload failed (${response.status}): ${text.slice(0, 200)}`)
  }

  return `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${objectPath}`
}
