import { getOptionalEnv } from './env'
import { getSupabaseAdmin } from './supabase'
import type { NormalizedArticle } from './types'

export type EnrichResult = {
  url: string
  body: string | null
  source: 'cache' | 'freenewsapi' | 'failed'
}

const FREE_NEWS_API_BASE_URL = 'https://api.freenewsapi.io/v1'
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const RATE_LIMITER_TIMEOUT_MS = 2_000
const REQUEST_TIMEOUT_MS = 5_000
const ARTICLE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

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

export async function requestFreeNewsApi(endpoint: URL): Promise<Response> {
  const apiKey = getOptionalEnv('FREE_NEWS_API_KEY')
  if (!apiKey) throw new Error('FREE_NEWS_API_KEY is not configured')

  const { data: requestSlot, error } = await getSupabaseAdmin()
    .rpc('reserve_fulltext_request_slot')
    .abortSignal(AbortSignal.timeout(RATE_LIMITER_TIMEOUT_MS))
  if (error) throw new Error(`Could not reserve FreeNewsAPI request slot: ${error.message}`)

  const requestAt = new Date(requestSlot).getTime()
  if (!Number.isFinite(requestAt)) throw new Error('FreeNewsAPI rate limiter returned an invalid request slot')
  const waitMs = Math.max(0, requestAt - Date.now())
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))

  return fetch(endpoint, {
    headers: {
      'x-api-key': apiKey,
      'User-Agent': 'MosaicNewsComparison/0.1',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
}

function normalizeOriginalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return url.toString()
  } catch {
    return null
  }
}

async function getStoredArticleDetails(uuid: string) {
  const { data, error } = await getSupabaseAdmin()
    .from('news_articles')
    .select('url, provider_original_url')
    .eq('provider', 'freenewsapi')
    .eq('provider_article_id', uuid)
    .maybeSingle()

  if (error) throw new Error(`Could not read FreeNewsAPI article metadata: ${error.message}`)
  return data
}

async function storeOriginalUrl(uuid: string, originalUrl: string): Promise<void> {
  const { error } = await getSupabaseAdmin()
    .from('news_articles')
    .update({ provider_original_url: originalUrl })
    .eq('provider', 'freenewsapi')
    .eq('provider_article_id', uuid)

  if (error) logFailure(uuid, `Could not cache publisher URL: ${error.message}`)
}

export async function getFreeNewsArticleDetails(uuid: string): Promise<{ body: string | null; originalUrl: string | null } | null> {
  if (!ARTICLE_UUID_PATTERN.test(uuid)) throw new Error('Invalid FreeNewsAPI article UUID')

  const article = await getStoredArticleDetails(uuid)
  if (!article) return null

  const cachedBody = await getCachedBody(article.url)
  const cachedOriginalUrl = normalizeOriginalUrl(article.provider_original_url)
  if (cachedBody && cachedOriginalUrl) {
    return { body: cachedBody, originalUrl: cachedOriginalUrl }
  }

  const endpoint = new URL(`${FREE_NEWS_API_BASE_URL}/details`)
  endpoint.searchParams.set('uuid', uuid)
  const response = await requestFreeNewsApi(endpoint)
  if (!response.ok) throw new Error(`FreeNewsAPI returned HTTP ${response.status}`)

  const payload: unknown = await response.json()
  const data = payload && typeof payload === 'object' && 'data' in payload
    ? payload.data
    : null
  const body = data && typeof data === 'object' && 'body' in data && typeof data.body === 'string'
    ? data.body.trim()
    : ''
  const originalUrl = data && typeof data === 'object' && 'original_url' in data
    ? normalizeOriginalUrl(data.original_url)
    : null

  if (body) await cacheBody(article.url, body)
  if (originalUrl) await storeOriginalUrl(uuid, originalUrl)
  return { body: body || cachedBody, originalUrl: originalUrl || cachedOriginalUrl }
}

async function enrichOne(article: Pick<NormalizedArticle, 'provider' | 'provider_article_id' | 'url'>): Promise<EnrichResult> {
  const { url } = article
  if (article.provider !== 'freenewsapi' || !article.provider_article_id) {
    return { url, body: null, source: 'failed' }
  }

  const cachedBody = await getCachedBody(url)
  if (cachedBody) return { url, body: cachedBody, source: 'cache' }

  try {
    const details = await getFreeNewsArticleDetails(article.provider_article_id)
    if (!details?.body) throw new Error('FreeNewsAPI returned an empty article body')
    return { url, body: details.body, source: 'freenewsapi' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Unknown FreeNewsAPI error'
    logFailure(url, reason)
    return { url, body: null, source: 'failed' }
  }
}

export async function enrichArticles(articles: Array<Pick<NormalizedArticle, 'provider' | 'provider_article_id' | 'url'>>): Promise<EnrichResult[]> {
  const uniqueArticles = Array.from(new Map(articles.map((article) => [article.url, article])).values())
  return Promise.all(uniqueArticles.map((article) => enrichOne(article)))
}
