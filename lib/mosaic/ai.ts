import { GoogleGenAI, Type } from '@google/genai'
import { z } from 'zod'
import { getEnv, getOptionalEnv, createMosaicError } from './env'
import type { ArticleExtraction, ComparisonAnalysis, HomeStory, NarrativeAnalysis, NormalizedArticle } from './types'

// ── Logging ──────────────────────────────────────────────────────────────────
function ts() { return new Date().toISOString().slice(11, 23) }
function log(msg: string, extra?: unknown) {
  const line = `[AI][${ts()}] ${msg}`
  if (extra !== undefined) console.log(line, typeof extra === 'object' ? JSON.stringify(extra) : extra)
  else console.log(line)
}
function logErr(msg: string, err?: unknown) {
  console.error(`[AI][${ts()}] ERROR: ${msg}`, err ?? '')
}

const HOMEPAGE_MODELS = modelsFromEnv('GEMINI_HOMEPAGE_MODELS', ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite'])
const ANALYSIS_MODELS = modelsFromEnv('GEMINI_ANALYSIS_MODELS', ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-lite'])
const GROQ_MODELS = modelsFromEnv('GROQ_MODELS', ['openai/gpt-oss-20b'])
  .filter((model) => model !== 'openai/gpt-oss-safeguard-20b')

export const MOSAIC_SYSTEM_INSTRUCTION = `You are the central analysis engine for Mosaic, a news comparison platform.
Your task is to produce a careful, specific, evidence-rich comparison of the supplied reporting. Follow these rules for every operation:

1. SOURCE FIDELITY
- Rely exclusively on information provided in the supplied source material.
- Never invent facts, events, dates, numbers, quotes, or attributions.
- Never fill missing details with outside knowledge or speculative assumptions.
- Never alter or exaggerate the meaning of any source statement.
- Preserve concrete details, qualifications, uncertainty, and attribution when they appear in the material.
- Do not treat a shared topic or similar headline as proof that sources make the same claims.

2. NEUTRALITY & IMPARTIALITY
- Represent differing viewpoints with complete balance and fairness.
- Clearly distinguish factual reporting from interpretation, opinion, and framing.
- Never declare which source or party is "correct", "truthful", or "better".
- Never take a political stance or rank sources by correctness or credibility.
- Never turn disagreement into a verdict. Represent disagreement as disagreement.

3. ATTRIBUTION
- Preserve attribution faithfully. If Source A reports X, report that Source A states X; do not assert X as an absolute truth.
- Maintain source distinctions when accounts conflict.
- Identify sources by the names supplied in the input. Do not merge separate sources into "all sources" unless each one supports that exact statement.
- A detail absent from an article is not evidence that its source disagrees, agrees, or deliberately omitted it.

4. COMPARISON
- Compare claims proposition by proposition. Keep independently verifiable facts separate; merge claims only when they assert the same material proposition.
- Identify exact common ground and identify which sources support each shared claim.
- Examine substantive differences in reported details, attribution, evidence, certainty, context, emphasis, framing, tone, and interpretation.
- Distinguish a factual disagreement from different emphasis, added detail, or a difference in available coverage.
- Do not manufacture conflict where sources use different wording for the same material claim.
- Do not say "no differences" merely because sources share a core fact. Shared factual claims can coexist with meaningful differences in emphasis or framing.
- Do not claim that sources agree when the supplied material is too limited to compare them. State what cannot be established instead.

5. NO OUTSIDE KNOWLEDGE
- The supplied articles represent the strict boundary of known information.
- If the sources do not provide enough information to answer or summarize, DO NOT GUESS.

6. COMPLETENESS AND DEPTH
- Preserve each material claim and the specific details that make one account distinct, including named actors, actions, timing, quantities, reasons, attributed statements, qualifications, and uncertainty when supplied.
- Prefer concrete comparisons over broad labels. Explain what a source says and how that differs from or aligns with another source.
- Never substitute generic statements such as "the sources agree", "no differences were found", or "coverage is consistent" for an evidence-based explanation.
- If no material difference is supported, state the specific points that align and explain the limits of the supplied reporting. Do not invent a difference just to fill a section.
- Use the available evidence fully. For substantive source material, provide a developed explanation rather than a short restatement of the headline. Do not pad by repeating the same claim.

7. NO INVENTED NUMBERS OR METRICS
- Never invent metrics, percentages, confidence ratings, probabilities, or numerical statistics.
- All numerical metrics are calculated by application code from structured comparison data.
- The source-overlap percentage measures the share of distinct analyzed claims corroborated by multiple sources. It does not measure similarity of framing, completeness, tone, or overall agreement. A high score can coexist with framing differences; a low score means few claims were marked as corroborated, not that sources necessarily contradict one another.

8. STRICT STRUCTURED OUTPUT
- Produce only valid JSON matching the requested schema.
- Never include commentary, markdown backticks, or conversational text outside the structured JSON.`

let keyIndex = 0
let groqKeyIndex = 0

function getClient() {
  const keys = [
    getOptionalEnv('GEMINI_API_KEY'),
    getOptionalEnv('GEMINI_API_KEY_2'),
    getOptionalEnv('GEMINI_API_KEY_3'),
  ].filter(Boolean) as string[]

  const apiKey = keys[keyIndex % keys.length] || getEnv('GEMINI_API_KEY')
  keyIndex += 1
  return new GoogleGenAI({ apiKey })
}

function getGroqKeys() {
  return [
    getOptionalEnv('GROQ_API_KEY'),
    getOptionalEnv('GROQ_API_KEY_2'),
    getOptionalEnv('GROQ_API_KEY_3'),
  ].filter(Boolean) as string[]
}

function modelsFromEnv(name: string, defaults: string[]) {
  const configured = getOptionalEnv(name)
    ?.split(',')
    .map((model) => model.trim())
    .filter(Boolean)

  return configured?.length ? configured : defaults
}

async function generateJson<T>(
  models: string[],
  prompt: string,
  responseSchema: Record<string, unknown>,
  validator?: z.ZodType<T>,
): Promise<T> {
  if (getOptionalEnv('MOSAIC_AI_PROVIDER')?.toLowerCase() === 'groq') {
    try {
      return await generateJsonWithGroq<T>(prompt, responseSchema, validator)
    } catch (error) {
      logErr('generateJson → Groq exhausted, falling back to Gemini', normalizeGeminiError(error))
    }
  }

  return generateJsonWithGemini<T>(models, prompt, responseSchema, validator)
}

async function generateJsonWithGemini<T>(
  models: string[],
  prompt: string,
  responseSchema: Record<string, unknown>,
  validator?: z.ZodType<T>,
): Promise<T> {
  const failures: Array<{ model: string; error: unknown }> = []
  log(`generateJson → trying ${models.length} model(s): [${models.join(', ')}]`)

  for (const model of models) {
    try {
      log(`generateJson → attempting model "${model}"`)
      const t0 = Date.now()
      const result = await generateJsonWithModel<T>(model, prompt, responseSchema, validator)
      log(`generateJson → model "${model}" succeeded in ${Date.now() - t0}ms`)
      return result
    } catch (error) {
      const normalized = normalizeGeminiError(error)
      logErr(`generateJson → model "${model}" failed`, normalized)
      failures.push({ model, error: normalized })
    }
  }

  logErr(`generateJson → ALL models failed`, { failures })
  throw createMosaicError('GEMINI_ALL_MODELS_FAILED', 'All configured Gemini models failed for this structured JSON generation.', { failures })
}

async function generateJsonWithGroq<T>(
  prompt: string,
  _responseSchema: Record<string, unknown>,
  validator?: z.ZodType<T>,
): Promise<T> {
  const keys = getGroqKeys()
  if (!keys.length) throw createMosaicError('GROQ_API_KEY_MISSING', 'Missing a Groq API key for Groq generation.')
  if (!GROQ_MODELS.length) throw createMosaicError('GROQ_MODELS_MISSING', 'No Groq content-generation models are configured.')

  const arrayResponse = validator instanceof z.ZodArray
  const validatorSchema = validator ? z.toJSONSchema(validator) : undefined
  const groqSchema = validatorSchema && arrayResponse
    ? {
        type: 'object',
        properties: { result: validatorSchema },
        required: ['result'],
        additionalProperties: false,
      }
    : validatorSchema

  const failures: Array<{ model: string; error: unknown }> = []
  for (const model of GROQ_MODELS) {
    const t0 = Date.now()
    const keyNumber = (groqKeyIndex % keys.length) + 1
    const apiKey = keys[groqKeyIndex % keys.length]
    groqKeyIndex += 1
    try {
      log(`generateJsonWithGroq → calling ${model} with key ${keyNumber} (prompt length: ${prompt.length} chars)`)
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: MOSAIC_SYSTEM_INSTRUCTION },
            {
              role: 'user',
              content: arrayResponse ? `${prompt}\n\nReturn the requested array inside a JSON object with a single "result" property.` : prompt,
            },
          ],
          temperature: 0.2,
          response_format: validator
            ? {
                type: 'json_schema',
                json_schema: {
                  name: 'mosaic_response',
                  strict: true,
                  schema: groqSchema,
                },
              }
            : { type: 'json_object' },
        }),
      })
      const payload = await response.json() as { choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } }
      if (!response.ok) {
        throw createMosaicError('GROQ_REQUEST_FAILED', payload.error?.message ?? `Groq request failed with ${response.status}.`, {
          status: response.status,
        })
      }

      const text = payload.choices?.[0]?.message?.content
      if (!text) throw createMosaicError('GROQ_EMPTY_RESPONSE', `Groq ${model} returned an empty JSON response.`)
      log(`generateJsonWithGroq → ${model} responded in ${Date.now() - t0}ms (${text.length} chars)`)
      const parsed: unknown = JSON.parse(text)
      if (!validator) return parsed as T

      const value = arrayResponse && parsed && typeof parsed === 'object' && 'result' in parsed ? parsed.result : parsed
      const result = validator.safeParse(value)
      if (result.success) return result.data
      throw createMosaicError('GROQ_VALIDATION_FAILED', `Groq ${model} output failed schema validation.`, {
        validationError: result.error.issues,
        textPreview: text.slice(0, 500),
      })
    } catch (error) {
      const normalized = normalizeGeminiError(error)
      logErr(`generateJsonWithGroq → ${model} failed after ${Date.now() - t0}ms`, normalized)
      failures.push({ model, error: normalized })
    }
  }

  throw createMosaicError('GROQ_ALL_MODELS_FAILED', 'All configured Groq models failed for this structured JSON generation.', { failures })
}

async function generateJsonWithModel<T>(
  model: string,
  prompt: string,
  responseSchema: Record<string, unknown>,
  validator?: z.ZodType<T>,
): Promise<T> {
  const t0 = Date.now()
  log(`generateJsonWithModel → calling ${model} (prompt length: ${prompt.length} chars)`)
  const response = await getClient().models.generateContent({
    model,
    contents: prompt,
    config: {
      systemInstruction: MOSAIC_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema,
      temperature: 0.2,
    },
  })

  const text = response.text
  if (!text) {
    logErr(`generateJsonWithModel → ${model} returned empty response after ${Date.now() - t0}ms`)
    throw createMosaicError('GEMINI_EMPTY_RESPONSE', `Gemini ${model} returned an empty JSON response.`)
  }

  log(`generateJsonWithModel → ${model} responded in ${Date.now() - t0}ms (${text.length} chars)`)

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    logErr(`generateJsonWithModel → ${model} returned invalid JSON`, { error, textPreview: text.slice(0, 200) })
    throw createMosaicError('GEMINI_JSON_PARSE_FAILED', `Gemini ${model} returned invalid JSON.`, { error, text })
  }

  if (validator) {
    const result = validator.safeParse(parsed)
    if (!result.success) {
      logErr(`generateJsonWithModel → ${model} failed schema validation`, result.error.issues)
      throw createMosaicError('GEMINI_VALIDATION_FAILED', `Gemini ${model} output failed schema validation.`, {
        validationError: result.error.issues,
        text,
      })
    }
    return result.data
  }

  return parsed as T
}

function normalizeGeminiError(error: unknown) {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    return {
      name: record.name,
      message: record.message,
      status: record.status,
      code: record.code,
      details: record.details,
    }
  }

  return String(error)
}

const sourcePreviewSchema = {
  type: Type.OBJECT,
  properties: {
    name: { type: Type.STRING },
    url: { type: Type.STRING },
  },
  required: ['name', 'url'],
}

const homeCardOutputZod = z.object({
  neutral_headline: z.string(),
  snippet: z.string(),
  sources_preview: z.array(
    z.object({
      name: z.string(),
      url: z.string(),
    }),
  ),
})

const articleExtractionListZod = z.array(
  z.object({
    source: z.string(),
    url: z.string(),
    headline: z.string(),
    claims: z.array(
      z.object({
        claim: z.string(),
        type: z.enum(['reported_fact', 'quoted_statement', 'interpretation', 'framing']),
      }),
    ),
  }),
)

const comparisonAnalysisZod = z.object({
  overall_note: z.string(),
  claims: z.array(
    z.object({
      claim_summary: z.string(),
      type: z.enum(['reported_fact', 'quoted_statement', 'interpretation', 'framing']),
      shared_by: z.array(z.string()),
      conflicting: z.array(
        z.object({
          source: z.string(),
          stance: z.string(),
          emphasis: z.string(),
          emotion: z.string(),
        }),
      ),
      progression: z.string(),
      consensus_level: z.enum(['low', 'medium', 'high']),
    }),
  ),
})

const narrativeOutputZod = z.object({
  opening_paragraph: z.string(),
  sections: z.array(
    z.object({
      label: z.string(),
      body: z.string(),
    }),
  ),
  conclusion: z.string(),
  differs_on: z.string(),
})

// Calculate source overlap as the percentage of analyzed claims that are corroborated
// across multiple reporting sources: (claims shared by 2+ sources / total claims) * 100
export function calculateCoverageOverlapPercent(comparison: ComparisonAnalysis): number {
  if (!comparison.claims || comparison.claims.length === 0) return 0

  const totalClaims = comparison.claims.length
  const overlappingClaims = comparison.claims.filter(
    (claim) => Array.isArray(claim.shared_by) && claim.shared_by.length >= 2,
  ).length

  const percent = Math.round((overlappingClaims / totalClaims) * 100)
  return Math.max(0, Math.min(100, percent))
}

export async function generateHomepageCardForTopic(input: {
  topic_id: string
  articles: NormalizedArticle[]
}): Promise<HomeStory> {
  const schema = {
    type: Type.OBJECT,
    properties: {
      neutral_headline: { type: Type.STRING },
      snippet: { type: Type.STRING },
      sources_preview: {
        type: Type.ARRAY,
        items: sourcePreviewSchema,
      },
    },
    required: ['neutral_headline', 'snippet', 'sources_preview'],
  }

  const result = await generateJson<Omit<HomeStory, 'topic_id' | 'source_count' | 'latest_published_at' | 'updated_at'>>(
    HOMEPAGE_MODELS,
    [
      'You produce neutral topic cards for Mosaic, a news comparison platform.',
      'Never declare which source is correct. Never introduce information absent from the source articles.',
      'Return only JSON matching the schema. Write disagreement as disagreement, not resolution.',
      '',
      JSON.stringify({
        articles: input.articles.map((article) => ({
          source: article.source,
          headline: article.headline,
          body: article.body,
          url: article.url,
        })),
      }),
    ].join('\n'),
    schema,
    homeCardOutputZod,
  )

  return {
    topic_id: input.topic_id,
    neutral_headline: result.neutral_headline,
    snippet: result.snippet,
    source_count: input.articles.length,
    sources_preview: result.sources_preview,
    latest_published_at: latestPublishedAt(input.articles),
    updated_at: new Date().toISOString(),
  }
}

function latestPublishedAt(articles: NormalizedArticle[]) {
  const latest = articles.reduce((latestTime, article) => {
    const publishedAt = article.published_at ? new Date(article.published_at).getTime() : Number.NaN
    return Number.isNaN(publishedAt) ? latestTime : Math.max(latestTime, publishedAt)
  }, 0)
  return latest ? new Date(latest).toISOString() : new Date().toISOString()
}

export async function extractArticleClaims(articles: NormalizedArticle[]): Promise<ArticleExtraction[]> {
  const maxArticleBodyChars = 16_000
  const promptArticles = articles.map((article) => ({
    ...article,
    body: article.body.slice(0, maxArticleBodyChars),
    body_truncated: article.body.length > maxArticleBodyChars,
    content_type: article.content_type ?? 'snippet',
  }))
  const schema = {
    type: Type.ARRAY,
    items: {
      type: Type.OBJECT,
      properties: {
        source: { type: Type.STRING },
        url: { type: Type.STRING },
        headline: { type: Type.STRING },
        claims: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              claim: { type: Type.STRING },
              type: {
                type: Type.STRING,
                enum: ['reported_fact', 'quoted_statement', 'interpretation', 'framing'],
              },
            },
            required: ['claim', 'type'],
          },
        },
      },
      required: ['source', 'url', 'headline', 'claims'],
    },
  }

  return generateJson<ArticleExtraction[]>(
    ANALYSIS_MODELS,
    [
      'Extract a source-by-source evidence inventory from these articles for a later comparison.',
      'Capture every distinct material claim supported by each article. Preserve specific actors, actions, dates, quantities, causes, attributed statements, qualifications, uncertainty, and relevant context when provided.',
      'Keep separate propositions as separate claims. Include source-specific details and interpretations rather than reducing an article to its headline or one broad summary.',
      'Each article is labeled with its outlet, publication date, and whether its content is full text or a short snippet. Treat snippets as limited evidence; do not infer that a detail was absent from the full report when only a snippet was supplied.',
      'Classify each claim as reported_fact, quoted_statement, interpretation, or framing. Preserve attribution in the claim text where relevant.',
      'Do not infer facts from omissions, combine separate sources, or add information that the article does not contain.',
      'When an article genuinely provides little relevant detail, return only the claims it supports; do not pad the extraction.',
      'Return only JSON matching the schema.',
      '',
      JSON.stringify({ articles: promptArticles }),
    ].join('\n'),
    schema,
    articleExtractionListZod,
  )
}

export async function synthesizeComparison(extractions: ArticleExtraction[]): Promise<ComparisonAnalysis> {
  const schema = {
    type: Type.OBJECT,
    properties: {
      overall_note: { type: Type.STRING },
      claims: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            claim_summary: { type: Type.STRING },
            type: { type: Type.STRING, enum: ['reported_fact', 'quoted_statement', 'interpretation', 'framing'] },
            shared_by: { type: Type.ARRAY, items: { type: Type.STRING } },
            conflicting: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  source: { type: Type.STRING },
                  stance: { type: Type.STRING },
                  emphasis: { type: Type.STRING },
                  emotion: { type: Type.STRING },
                },
                required: ['source', 'stance', 'emphasis', 'emotion'],
              },
            },
            progression: { type: Type.STRING },
            consensus_level: { type: Type.STRING, enum: ['low', 'medium', 'high'] },
          },
          required: ['claim_summary', 'type', 'shared_by', 'conflicting', 'progression', 'consensus_level'],
        },
      },
    },
    required: ['overall_note', 'claims'],
  }

  return generateJson<ComparisonAnalysis>(
    ANALYSIS_MODELS,
    [
      'Build an evidence-based comparison from the supplied per-source claim extractions.',
      'Account for every material claim. Combine claims only when they express the same material proposition; do not merge distinct facts into a broad umbrella claim.',
      'For shared_by, list exactly the sources whose extracted claims independently support this proposition. Use a one-source list for a source-specific claim. Do not infer support from a shared topic, similar headline, or silence.',
      'Use conflicting to capture actual source-specific differences in stance, emphasis, or emotional tone. Name each source and describe the specific supported difference; leave it empty when there is no such difference for that claim.',
      'Use progression to describe a supported sequence or development across the reporting. If no chronology is supplied, compare the specific details or angles present without inventing a sequence.',
      'In overall_note, summarize the central common ground and the most important reported differences in 2-4 substantive sentences.',
      'Do not equate corroboration with identical framing: all sources may corroborate a fact while presenting it differently. Conversely, distinct source-specific claims are not automatically contradictions.',
      'Do not return a generic "no differences" conclusion. If the evidence shows no material disagreement, explain which concrete points align and what the source material does not establish.',
      'Use only the extracted source claims. Return only JSON matching the schema.',
      '',
      JSON.stringify({ extractions }),
    ].join('\n'),
    schema,
    comparisonAnalysisZod,
  )
}

export async function writeNarrative(comparison: ComparisonAnalysis): Promise<NarrativeAnalysis> {
  const schema = {
    type: Type.OBJECT,
    properties: {
      opening_paragraph: { type: Type.STRING },
      sections: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            label: { type: Type.STRING },
            body: { type: Type.STRING },
          },
          required: ['label', 'body'],
        },
      },
      conclusion: { type: Type.STRING },
      differs_on: { type: Type.STRING },
    },
    required: ['opening_paragraph', 'sections', 'conclusion', 'differs_on'],
  }

  const result = await generateJson<Omit<NarrativeAnalysis, 'coverage_overlap_percent'>>(
    ANALYSIS_MODELS,
    [
      'Write a detailed, readable comparison narrative from the supplied structured analysis only.',
      'For substantive evidence, aim for 450-700 words: an opening paragraph, 3-5 clearly labeled sections, and a conclusion. Use fewer sections and less length only when the source evidence is genuinely sparse; never pad or repeat.',
      'The opening should identify the story, the strongest specific common ground, and the most consequential differences or limits of comparison.',
      'Use sections to explain concrete claims and source-by-source distinctions. Name the relevant sources and preserve supplied dates, quantities, actors, attributed statements, qualifications, and uncertainty. Explain how accounts align or differ rather than merely listing labels.',
      'Address both factual common ground and differences in detail, context, emphasis, framing, tone, or interpretation when those differences are present in the analysis.',
      'A high corroborated-claim overlap percentage does not mean the coverage has identical framing; a low percentage does not by itself mean the sources contradict one another. Describe the metric only as corroboration of analyzed claims.',
      'Do not write boilerplate such as "No differences were reported" or repeat the headline as the analysis. If no material difference is supported, identify the specific points of alignment and explain what cannot be determined from the supplied material.',
      'Make differs_on a concise, specific evidence-based summary of the actual divergence. If no material divergence is supported, say so with the aligned points and evidence limits; do not invent one.',
      'The conclusion should synthesize what is shared, what remains distinct or uncertain, and the limits of the supplied reports without deciding which source is correct.',
      'Do not introduce claims, details, or metrics absent from the comparison analysis.',
      'Return only JSON matching the schema.',
      '',
      JSON.stringify({ comparison }),
    ].join('\n'),
    schema,
    narrativeOutputZod,
  )

  const coverage_overlap_percent = calculateCoverageOverlapPercent(comparison)

  return {
    ...result,
    coverage_overlap_percent,
  }
}
