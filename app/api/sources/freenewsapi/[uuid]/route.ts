import { getFreeNewsArticleDetails } from '../../../../../lib/mosaic/fulltext'

const ARTICLE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export async function GET(_request: Request, context: { params: Promise<{ uuid: string }> }) {
  const { uuid } = await context.params
  if (!ARTICLE_UUID_PATTERN.test(uuid)) {
    return Response.json({ error: 'Invalid FreeNewsAPI article UUID.' }, { status: 400 })
  }

  try {
    const details = await getFreeNewsArticleDetails(uuid)
    if (!details) return Response.json({ error: 'FreeNewsAPI article not found.' }, { status: 404 })
    if (!details.originalUrl) {
      return Response.json({ error: 'FreeNewsAPI did not provide a publisher URL.' }, { status: 502 })
    }

    return Response.redirect(details.originalUrl, 302)
  } catch (error) {
    console.error(`[API Error] FreeNewsAPI source redirect failed for UUID ${uuid}:`, error)
    return Response.json({ error: 'Could not resolve the FreeNewsAPI source URL.' }, { status: 502 })
  }
}
