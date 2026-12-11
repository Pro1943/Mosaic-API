import { NextResponse } from 'next/server'
import { toMosaicError } from '@/lib/mosaic/env'
import { getLiveStatsDatabaseCounts } from '@/lib/mosaic/db'
import { checkRateLimit, getClientIp } from '@/lib/mosaic/rateLimit'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const NEWS_PROVIDER_KEYS = [
  'GNEWS_API_KEY',
  'NEWSDATA_API_KEY',
  'CURRENTS_API_KEY',
  'FREE_NEWS_API_KEY',
] as const

export async function GET(request: Request) {
  const ip = getClientIp(request)
  if (!checkRateLimit(`stats:${ip}`, 30, 60_000)) {
    return NextResponse.json(
      { error: { code: 'RATE_LIMITED', message: 'Too many requests. Please wait before retrying.' } },
      {
        status: 429,
        headers: {
          'Retry-After': '60',
          'X-RateLimit-Limit': '30',
          'X-RateLimit-Window': '60s',
        },
      },
    )
  }

  try {
    const counts = await getLiveStatsDatabaseCounts()
    const providers = NEWS_PROVIDER_KEYS.filter((key) => Boolean(process.env[key]?.trim())).length
    return NextResponse.json({ ...counts, providers })
  } catch (error) {
    console.error('[API Error] /api/stats failed:', error)
    return NextResponse.json(
      { error: toMosaicError(error, 'STATS_UNAVAILABLE') },
      { status: 503 },
    )
  }
}
