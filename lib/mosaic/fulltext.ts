import { getOptionalEnv } from './env'
import { getSupabaseAdmin } from './supabase'

export type EnrichResult = {
  url: string
  body: string | null
  source: 'cache' | 'freenewsapi' | 'failed'
}

const FREE_NEWS_API_URL = 'https://freenewsapi.ai/v1/article'
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const RATE_LIMITER_TIMEOUT_MS = 2_000
const REQUEST_TIMEOUT_MS = 5_000

function logFailure(url: string, reason: string) {
  let safeUrl = url
  try {
    const parsed = new URL(url)
    safeUrl = `${parsed.origin}${parsed.pathname}`
  } catch {
    safeUrl = '[invalid URL]'
  }
  console.error(`[FullText] Enrichment failed for ${safeUrl}: ${reason}`)
}

async function getCachedBody(url: string): Promise<string | null> {
  try {
    const { data, error } = await getSupabaseAdmin()
      .from('fulltext_cache')
      .select('body, fetched_at')
      .eq('url', url)
      .maybeSingle()

    if (error) {
      logFailure(url, `Supabase cache read failed: ${error.message}`)
      return null
    }

    const fetchedAt = typeof data?.fetched_at === 'string' ? new Date(data.fetched_at).getTime() : Number.NaN
    if (typeof data?.body !== 'string' || !Number.isFinite(fetchedAt) || Date.now() - fetchedAt > CACHE_TTL_MS) {
      return null
    }

    return data.body.trim() ? data.body : null
  } catch (error) {
    logFailure(url, error instanceof Error ? `Supabase cache read failed: ${error.message}` : 'Supabase cache read failed')
    return null
  }
}

async function cacheBody(url: string, body: string): Promise<void> {
  try {
    const { error } = await getSupabaseAdmin()
      .from('fulltext_cache')
      .upsert(
        { url, body, fetched_at: new Date().toISOString() },
        { onConflict: 'url' },
      )

    if (error) logFailure(url, `Supabase cache write failed: ${error.message}`)
  } catch (error) {
    logFailure(url, error instanceof Error ? `Supabase cache write failed: ${error.message}` : 'Supabase cache write failed')
  }
}

async function fetchAtProviderRate(url: string, apiKey: string): Promise<Response> {
  const { data: requestSlot, error } = await getSupabaseAdmin()
    .rpc('reserve_fulltext_request_slot')
    .abortSignal(AbortSignal.timeout(RATE_LIMITER_TIMEOUT_MS))
  if (error) throw new Error(`Could not reserve FreeNewsAPI request slot: ${error.message}`)

  const requestAt = new Date(requestSlot).getTime()
  if (!Number.isFinite(requestAt)) throw new Error('FreeNewsAPI rate limiter returned an invalid request slot')
  const waitMs = Math.max(0, requestAt - Date.now())
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))

  const endpoint = new URL(FREE_NEWS_API_URL)
  endpoint.searchParams.set('url', url)
  endpoint.searchParams.set('full_text', 'true')

  return fetch(endpoint, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
}

async function enrichOne(url: string): Promise<EnrichResult> {
  const cachedBody = await getCachedBody(url)
  if (cachedBody) return { url, body: cachedBody, source: 'cache' }

  const apiKey = getOptionalEnv('FREE_NEWS_API_KEY')
  if (!apiKey) {
    logFailure(url, 'FREE_NEWS_API_KEY is not configured')
    return { url, body: null, source: 'failed' }
  }

  try {
    const response = await fetchAtProviderRate(url, apiKey)
    if (!response.ok) throw new Error(`FreeNewsAPI returned HTTP ${response.status}`)

    const payload: unknown = await response.json()
    const body = payload && typeof payload === 'object' && 'text' in payload && typeof payload.text === 'string'
      ? payload.text.trim()
      : ''
    if (!body) throw new Error('FreeNewsAPI returned an empty article body')

    await cacheBody(url, body)
    return { url, body, source: 'freenewsapi' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Unknown FreeNewsAPI error'
    logFailure(url, reason)
    return { url, body: null, source: 'failed' }
  }
}

export async function enrichArticles(urls: string[]): Promise<EnrichResult[]> {
  const uniqueUrls = [...new Set(urls)]
  const results = await Promise.all(uniqueUrls.map((url) => enrichOne(url)))
  const resultByUrl = new Map(results.map((result) => [result.url, result]))
  return urls.map((url) => resultByUrl.get(url) ?? { url, body: null, source: 'failed' })
}
