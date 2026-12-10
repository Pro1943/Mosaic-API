import { createHash } from 'crypto'
import {
  acquireIngestionLease,
  deleteInvalidTopics,
  deleteOldStories,
  getArticlesForTopic,
  getCachedComparison,
  getCachedExtractions,
  getCachedNarrative,
  getHomeStories,
  getPreferredHomeStories,
  getTopicsNeedingHomepageCards,
  getUncachedTopics,
  isRetainedArticle,
  needsIngestion,
  recordIngestionRun,
  releaseIngestionLease,
  upsertArticlesAndTopics,
  upsertComparison,
  upsertExtractions,
  upsertNarrative,
  upsertHomepageCards,
} from './db'
import { enrichArticles } from './fulltext'
import { createMosaicError } from './env'
import { extractArticleClaims, generateHomepageCardForTopic, synthesizeComparison, writeNarrative } from './ai'
import { fetchAllNews } from './news'
import type { AnalysisSourceMode, ComparisonAnalysis, HomeStory, NarrativeAnalysis, NormalizedArticle } from './types'

type TopicArticleRow = Awaited<ReturnType<typeof getArticlesForTopic>>[number]
type AnalysisArticle = TopicArticleRow & { content_type?: 'full_text' | 'snippet' }

export type EnrichmentMode = 'fulltext' | 'partial' | 'fallback' | 'disabled'
export type ComparisonResult = { comparison: ComparisonAnalysis; enrichmentMode: EnrichmentMode; sourceSignature: string }
export type NarrativeResult = { narrative: NarrativeAnalysis; enrichmentMode: EnrichmentMode }

const comparisonFlights = new Map<string, Promise<ComparisonResult>>()
const narrativeFlights = new Map<string, Promise<NarrativeResult>>()

// ── Logging ────────────────────────────────────────────────────────────────────

function ts() {
  return new Date().toISOString().slice(11, 23) // HH:MM:SS.mmm
}

function log(tag: string, msg: string, extra?: unknown) {
  const line = `[Pipeline][${ts()}] [${tag}] ${msg}`
  if (extra !== undefined) {
    console.log(line, typeof extra === 'object' ? JSON.stringify(extra) : extra)
  } else {
    console.log(line)
  }
}

function logErr(tag: string, msg: string, err?: unknown) {
  console.error(`[Pipeline][${ts()}] [${tag}] ERROR: ${msg}`, err ?? '')
}

// ── Core ingest ────────────────────────────────────────────────────────────────

export async function ingest() {
  log('ingest', 'Starting full news fetch from all providers')
  try {
    const result = await fetchAllNews()
    log('ingest', `Fetch complete — ${result.articles.length} deduplicated articles`, {
      succeeded: result.succeeded,
      failed: result.failed.map((f) => f.provider),
    })
    const topicIds = await upsertArticlesAndTopics(result.articles)
    await deleteInvalidTopics(topicIds)
    log('ingest', 'Articles and topics upserted to Supabase')
    await recordIngestionRun('success', {
      succeeded: result.succeeded,
      failed: result.failed,
      article_count: result.articles.length,
    })
    log('ingest', 'Ingestion run recorded as success')
    return result
  } catch (error) {
    logErr('ingest', 'Ingestion failed', error)
    await recordIngestionRun('failed', error instanceof Error ? { message: error.message } : error).catch(() => undefined)
    throw error
  }
}

// ── Cached homepage ────────────────────────────────────────────────────────────

export async function getCachedHomepage(limit = 3, offset = 0): Promise<HomeStory[]> {
  const stories = await getPreferredHomeStories(limit, offset)

  if (!stories.length && offset === 0) {
    throw createMosaicError('NO_HOME_STORIES', 'No homepage stories are cached yet.')
  }

  return stories
}

// ── Generate more cards on demand ─────────────────────────────────────────────

export async function generateMoreHomepageCards(count = 3): Promise<HomeStory[]> {
  log('generateMore', `Requesting ${count} additional uncached topic cards`)
  const topics = await getUncachedTopics(count * 2)
  if (!topics.length) {
    log('generateMore', 'No uncached topics found — nothing to generate')
    return []
  }
  log('generateMore', `Found ${topics.length} candidate uncached topics, checking articles`)

  const topicArticles = await Promise.all(
    topics.map(async (topic) => ({
      topic,
      articles: (await getArticlesForTopic(topic.id)).filter(isRetainedArticle),
    })),
  )

  // Only select topics with >= 2 distinct sources (Mosaic comparison requires multi-source)
  const multiSource = topicArticles.filter((t) => {
    const uniqueSources = new Set(t.articles.map((a) => a.source.toLowerCase().trim()))
    return t.articles.length >= 2 && uniqueSources.size >= 2
  }).sort((a, b) => topicQuality(b.articles) - topicQuality(a.articles))
  const selected = multiSource.slice(0, count)

  log('generateMore', `Selected ${selected.length} multi-source topics for cards`)

  const generated = await mapWithConcurrency(selected, 4, async ({ topic, articles }) => {
    if (articles.length === 0) return null
    log('generateMore', `Generating card for topic "${topic.title_hint}" (${articles.length} articles)`)
    const t0 = Date.now()
    try {
      const card = await generateHomepageCardForTopic({
        topic_id: topic.id,
        articles: articles.map(articleRowToNormalized),
      })
      log('generateMore', `Card done for "${topic.title_hint}" in ${Date.now() - t0}ms`)
      return card
    } catch (err) {
      logErr('generateMore', `Card failed for "${topic.title_hint}"`, err)
      return null
    }
  })

  const stories = generated.filter(Boolean) as HomeStory[]
  if (stories.length > 0) {
    await upsertHomepageCards(stories)
    log('generateMore', `Cached ${stories.length} new cards`)
  }
  return stories
}

// ── Segment refresh ────────────────────────────────────────────────────────────

export async function refreshSegment(segment: 'initial' | 'rest' | 'all' = 'initial') {
  log('refreshSegment', `Starting segment="${segment}"`)

  const acquired = await acquireIngestionLease()
  if (!acquired) {
    log('refreshSegment', 'Could not acquire lease — another refresh is running')
    const existing = await getHomeStories(3, 0).catch(() => [])
    log('refreshSegment', `Lease busy — returning ${existing.length} existing stories`)
    return { story_count: existing.length }
  }

  try {
    const stale = await needsIngestion()
    log('refreshSegment', `needsIngestion=${stale}`)

    if (stale) {
      log('refreshSegment', 'Data is stale or cache is empty — running cleanup and fetch')
      await deleteOldStories(3)

      if (segment === 'initial' || segment === 'all') {
        log(segment, 'Fetching all 4 news providers in parallel')
        const t0 = Date.now()
        const result = await fetchAllNews().catch((err) => {
          logErr(segment, 'All provider fetches failed', err)
          return null
        })
        const articles = result?.articles ?? []
        log(segment, `All providers returned ${articles.length} deduplicated articles in ${Date.now() - t0}ms`, {
          succeeded: result?.succeeded ?? [],
          failed: result?.failed.map((provider) => provider.provider) ?? [],
        })

        if (articles.length > 0 && result) {
          const topicIds = await upsertArticlesAndTopics(articles)
          log(segment, 'Articles upserted to Supabase')
          await deleteInvalidTopics(topicIds)
          log(segment, 'Invalid topics pruned')
          log(segment, 'Generating first 3 homepage cards (concurrency 4)')
          await regenerateHomepageCards(3)
          log(segment, 'Initial card generation complete')

          await recordIngestionRun('success', {
            segment,
            providers: result.succeeded,
            failed: result.failed,
            article_count: articles.length,
          }).catch(() => undefined)
          log(segment, 'Ingestion run recorded')
        } else {
          log(segment, 'No articles returned by any provider')
        }

      } else if (segment === 'rest') {
        log('rest', 'Refreshing additional cards from already-ingested provider articles')
        await generateMoreHomepageCards(3)
      }
    } else {
      // Data is fresh, but verify cache has at least 3 stories:
      const existing = await getHomeStories(3, 0)
      if (existing.length < 3) {
        log('refreshSegment', `Cache has only ${existing.length} stories — generating cards from existing topics in DB`)
        await regenerateHomepageCards(3)
      } else {
        log('refreshSegment', `Data is still fresh and cache has ${existing.length} stories — no action needed`)
      }
    }

    const stories = await getPreferredHomeStories(10, 0)
    log('refreshSegment', `Segment="${segment}" complete — ${stories.length} stories in cache`)
    return { story_count: stories.length }
  } catch (err) {
    logErr('refreshSegment', `Segment="${segment}" threw`, err)
    throw err
  } finally {
    await releaseIngestionLease().catch(() => undefined)
    log('refreshSegment', `Lease released for segment="${segment}"`)
  }
}

export async function refreshHomepageCategory() {
  return refreshSegment('initial')
}

// ── Homepage card generation ───────────────────────────────────────────────────

/**
 * Regenerate homepage cards.
 * @param limit  Max number of cards to generate. Defaults to 3.
 */
export async function regenerateHomepageCards(limit = 3) {
  log('regen', `Loading topics to generate cards for (limit ${limit})`)
  const candidateTopics = await getTopicsNeedingHomepageCards(limit * 3)
  log('regen', `${candidateTopics.length} candidate topics to check`)

  if (!candidateTopics.length) {
    log('regen', 'No topics found in DB — nothing to generate')
    return []
  }

  // Load articles for all candidate topics in parallel
  const topicArticles = await Promise.all(
    candidateTopics.map(async (topic) => ({
      topic,
      articles: (await getArticlesForTopic(topic.id)).filter(isRetainedArticle),
    })),
  )

  // Only select topics with >= 2 distinct sources (Mosaic comparison requires multi-source)
  const multiSource = topicArticles.filter((t) => {
    const uniqueSources = new Set(t.articles.map((a) => a.source.toLowerCase().trim()))
    return t.articles.length >= 2 && uniqueSources.size >= 2
  }).sort((a, b) => topicQuality(b.articles) - topicQuality(a.articles))
  const selected = multiSource.slice(0, limit)

  log('regen', `Selected ${selected.length} multi-source topics for cards`)

  const generated = await mapWithConcurrency(selected, 4, async ({ topic, articles }) => {
    if (articles.length === 0) return null
    log('regen', `→ Generating card for "${topic.title_hint}" (${articles.length} article(s))`)
    const t0 = Date.now()
    try {
      const card = await generateHomepageCardForTopic({
        topic_id: topic.id,
        articles: articles.map(articleRowToNormalized),
      })
      log('regen', `✓ Card done for "${topic.title_hint}" in ${Date.now() - t0}ms`)
      return card
    } catch (err) {
      logErr('regen', `✗ Card failed for "${topic.title_hint}"`, err)
      return null
    }
  })

  const stories = generated.filter(Boolean) as HomeStory[]
  log('regen', `Generated ${stories.length}/${selected.length} cards — upserting to cache`)
  if (stories.length > 0) {
    await upsertHomepageCards(stories)
    log('regen', 'Cache upsert complete')
  }
  return stories
}

// ── Article page helpers ───────────────────────────────────────────────────────

export async function getOrCreateComparison(topicId: string): Promise<ComparisonResult> {
  const active = comparisonFlights.get(topicId)
  if (active) return active

  const work = createComparison(topicId).finally(() => comparisonFlights.delete(topicId))
  comparisonFlights.set(topicId, work)
  return work
}

async function createComparison(topicId: string): Promise<ComparisonResult> {
  const articles = await getArticlesForTopic(topicId)
  if (articles.length < 2) {
    throw createMosaicError('INSUFFICIENT_TOPIC_SOURCES', 'A comparison requires at least two source articles for this topic.', {
      topicId,
      articleCount: articles.length,
    })
  }

  const enrichmentEnabled = process.env.FULLTEXT_ENRICHMENT?.trim().toLowerCase() !== 'false'
  let enrichmentMode: EnrichmentMode = enrichmentEnabled ? 'fallback' : 'disabled'
  let sourceMode: AnalysisSourceMode = 'snippets'
  let analysisArticles: AnalysisArticle[] = articles.map((article) => ({ ...article, content_type: 'snippet' }))

  if (enrichmentEnabled) {
    const enrichmentResults = await enrichArticles(articles.map((article) => ({
      provider: article.provider,
      provider_article_id: article.provider_article_id,
      url: article.url,
    })))
    const resultsByUrl = new Map(enrichmentResults.map((result) => [result.url, result]))
    const enrichedSourceCount = new Set(
      articles
        .filter((article) => resultsByUrl.get(article.url)?.body)
        .map((article) => article.source.trim().toLowerCase())
        .filter(Boolean),
    ).size

    if (enrichedSourceCount >= 2) {
      analysisArticles = articles.map((article) => {
        const body = resultsByUrl.get(article.url)?.body
        return body
          ? { ...article, body, content_type: 'full_text' }
          : { ...article, content_type: 'snippet' }
      })
      const hasSnippetFallback = analysisArticles.some((article) => article.content_type === 'snippet')
      enrichmentMode = hasSnippetFallback ? 'partial' : 'fulltext'
      sourceMode = hasSnippetFallback ? 'mixed' : 'fulltext'
    }
  }

  const signatureArticles = analysisArticles.map((article) => ({
    url: article.url,
    source: article.source,
    headline: article.headline,
    published_at: article.published_at,
    content_type: article.content_type,
    body: article.body,
  })).sort((left, right) => left.url.localeCompare(right.url))
  const sourceSignature = createHash('sha256').update(JSON.stringify(signatureArticles)).digest('hex')
  const cached = await getCachedComparison(topicId, sourceMode, sourceSignature)
  if (cached && cached.claims.length > 0) return { comparison: cached, enrichmentMode, sourceSignature }

  const extractions = await getOrCreateSourceClaims(topicId, analysisArticles, sourceMode, sourceSignature)
  const comparison = await synthesizeComparison(extractions)
  if (!comparison.claims.length) {
    throw createMosaicError('COMPARISON_EMPTY_CLAIMS', 'The comparison analysis produced no claims for this topic.', { topicId })
  }
  await upsertComparison(topicId, sourceMode, sourceSignature, comparison)
  return { comparison, enrichmentMode, sourceSignature }
}

export async function getOrCreateNarrative(topicId: string): Promise<NarrativeResult> {
  const active = narrativeFlights.get(topicId)
  if (active) return active

  const work = createNarrative(topicId).finally(() => narrativeFlights.delete(topicId))
  narrativeFlights.set(topicId, work)
  return work
}

async function createNarrative(topicId: string): Promise<NarrativeResult> {
  const comparisonResult = await getOrCreateComparison(topicId)
  const sourceMode = analysisSourceMode(comparisonResult.enrichmentMode)
  const cached = await getCachedNarrative(topicId, sourceMode, comparisonResult.sourceSignature)
  if (cached && cached.sections.length > 0 && cached.differs_on.trim().toLowerCase() !== 'none') {
    return { narrative: cached, enrichmentMode: comparisonResult.enrichmentMode }
  }

  let narrative = await writeNarrative(comparisonResult.comparison)
  if (!narrative.sections.some((section) => section.label.trim() && section.body.trim())) {
    const overallNote = comparisonResult.comparison.overall_note.trim()
    if (!overallNote) {
      throw createMosaicError('NARRATIVE_EMPTY_DIFFERENCES', 'The narrative analysis produced no usable content for this topic.', { topicId })
    }
    narrative = {
      ...narrative,
      opening_paragraph: narrative.opening_paragraph.trim() || overallNote,
      sections: [{ label: 'Available reporting', body: overallNote }],
      conclusion: narrative.conclusion.trim() || 'The available source material does not support further comparison.',
      differs_on: narrative.differs_on.trim() || 'The available source material does not establish a material difference.',
    }
  }
  if (!narrative.differs_on.trim() || narrative.differs_on.trim().toLowerCase() === 'none') {
    narrative = { ...narrative, differs_on: 'No material difference is established by the available source material.' }
  }
  await upsertNarrative(topicId, sourceMode, comparisonResult.sourceSignature, narrative)
  return { narrative, enrichmentMode: comparisonResult.enrichmentMode }
}

async function getOrCreateSourceClaims(
  topicId: string,
  articles: AnalysisArticle[],
  sourceMode: AnalysisSourceMode,
  sourceSignature: string,
) {
  const cached = await getCachedExtractions(topicId, sourceMode, sourceSignature)
  if (cached && cached.some((extraction) => extraction.claims.length > 0)) return cached

  if (articles.length < 2) {
    throw createMosaicError('INSUFFICIENT_TOPIC_SOURCES', 'A comparison requires at least two source articles for this topic.', {
      topicId,
      articleCount: articles.length,
    })
  }

  let extractions = await extractArticleClaims(articles.map(articleRowToNormalized))
  if (!extractions.some((extraction) => extraction.claims.length > 0)) {
    console.warn(`[Pipeline] AI returned no claims for topic "${topicId}"; using supplied source text as framing evidence.`)
    extractions = articles.map((article) => {
      const availableText = [article.headline, article.body.trim()]
        .filter(Boolean)
        .join(' — ')
        .slice(0, 1_600)
      const contentLabel = article.content_type === 'full_text' ? 'full text' : 'headline and summary'
      return {
        source: article.source,
        url: article.url,
        headline: article.headline,
        claims: [{ claim: `Available ${contentLabel}: ${availableText}`, type: 'framing' as const }],
      }
    })
  }

  if (!extractions.some((extraction) => extraction.claims.length > 0)) {
    throw createMosaicError('SOURCE_CLAIMS_EMPTY', 'No source claims were extracted for this topic.', {
      topicId,
      articleCount: articles.length,
      sources: articles.map((article) => article.source),
      headlines: articles.map((article) => article.headline),
    })
  }
  await upsertExtractions(topicId, sourceMode, sourceSignature, extractions)
  return extractions
}

function analysisSourceMode(enrichmentMode: EnrichmentMode): AnalysisSourceMode {
  if (enrichmentMode === 'fulltext') return 'fulltext'
  if (enrichmentMode === 'partial') return 'mixed'
  return 'snippets'
}

// ── Utilities ──────────────────────────────────────────────────────────────────

function articleRowToNormalized(article: AnalysisArticle): NormalizedArticle {
  return {
    provider: article.provider ?? 'unknown',
    source: article.source,
    headline: article.headline,
    author: article.author,
    published_at: article.published_at,
    body: article.body,
    url: article.url,
    provider_article_id: article.provider_article_id,
    provider_original_url: article.provider_original_url,
    content_type: article.content_type,
  }
}

function topicQuality(articles: TopicArticleRow[]) {
  const sources = new Set(articles.map((article) => article.source.toLowerCase().trim())).size
  const providers = new Set(articles.map((article) => article.provider).filter((provider) => provider && provider !== 'unknown')).size
  return providers * 100 + sources * 10 + articles.length
}

async function mapWithConcurrency<Input, Output>(items: Input[], limit: number, worker: (item: Input) => Promise<Output>) {
  const results: Output[] = []
  let index = 0

  async function run() {
    while (index < items.length) {
      const currentIndex = index
      index += 1
      results[currentIndex] = await worker(items[currentIndex])
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}
