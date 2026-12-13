<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/pro1943/mosaic/main/public/mosaic-mark-dark.svg">
    <img src="https://raw.githubusercontent.com/pro1943/mosaic/main/public/mosaic-mark.svg" width="64" alt="Mosaic">
  </picture>

  <h1>Mosaic API</h1>
  <p><strong>The source-comparison service behind Mosaic.</strong></p>
  <p>Gather recent reporting, group coverage by story, and help readers compare what different outlets say.</p>

  <p>
    <a href="https://mosaic-api-avi4.onrender.com/health">API health</a>
    &nbsp;·&nbsp;
    <a href="https://mosaicnews-web.vercel.app">Open Mosaic</a>
    &nbsp;·&nbsp;
    <a href="https://github.com/pro1943/mosaic">Web application</a>
  </p>
</div>

---

## Table of Contents

- [About](#about)
- [Features](#features)
- [Tech Stack](#tech-stack)
- [Architecture](#architecture)
- [Project Structure](#project-structure)
- [Getting Started](#getting-started)
- [Configuration](#configuration)
- [Security](#security)
- [How to Contribute](#how-to-contribute)
- [What's Next](#whats-next)
- [License](#license)
- [Acknowledgements](#acknowledgements)
- [Author](#author)

---

## About

Mosaic API powers the feed and story-analysis experience in [Mosaic](https://mosaicnews-web.vercel.app). It collects coverage from multiple news providers, filters and clusters related articles, and serves cached stories to the web application.

When a reader opens a story, the API can enrich indexed FreeNewsAPI articles with full text and generate a structured, source-by-source comparison and narrative. The aim is to show common ground and differences in emphasis while preserving attribution—not to decide which outlet is correct.

This repository contains the backend API. The reader-facing web app is maintained separately in [pro1943/mosaic](https://github.com/pro1943/mosaic).

---

## Features

- **Multi-provider ingestion:** GNews, NewsData, Currents, and FreeNewsAPI are fetched independently; one provider failing does not prevent the others from returning coverage.
- **Story clustering:** Recent, news-like articles are grouped by headline similarity. A story needs at least two distinct outlet labels to qualify for comparison.
- **Cached feed:** Story cards and analysis are persisted in Supabase; stale feed data triggers a background refresh.
- **On-demand analysis:** Claim extraction, comparison, and narrative generation run when a reader opens a story, with results cached for reuse.
- **Lazy full-text lookup:** FreeNewsAPI article details are requested by stored UUID on demand. If fewer than two distinct outlets can be enriched, comparisons fall back to the available provider summaries.
- **AI failover:** Groq is the primary structured-generation provider when configured; Gemini is used when the Groq model chain fails. Generated results are validated before caching.
- **Operational endpoints:** Health and database-readiness checks, plus authenticated maintenance routes for pruning stale data.

---

## Tech Stack

| Area | Technology |
| --- | --- |
| API runtime | Next.js 16 route handlers on Node.js |
| Language | TypeScript |
| Persistence and cache | Supabase Postgres |
| AI providers | Groq and Google Gemini |
| News providers | GNews, NewsData, Currents, FreeNewsAPI |
| Output validation | Zod |
| Deployment | Render |

---

## Architecture

```mermaid
flowchart TD
    Web["Mosaic web client"] -->|HTTPS and JSON| Routes["Next.js API routes"]
    Routes -->|Read and write| DB[("Supabase Postgres")]
    Routes --> Pipeline["Feed and analysis pipeline"]
    Pipeline -->|Ingestion| News["GNews<br/>NewsData<br/>Currents<br/>FreeNewsAPI"]
    Pipeline -->|Structured generation| Groq["Groq"]
    Groq -->|Unavailable or failed validation| Gemini["Gemini fallback"]
    Pipeline -->|On story open| Details["FreeNewsAPI article details"]
    Pipeline -->|Persist articles and analysis| DB
```

The feed endpoints serve cached stories first, showing stories with coverage published in the last five days. When the feed is missing or stale, the API runs ingestion and schedules additional work after responding. Feed articles and story cards older than five days are pruned during stale-feed refresh. Opening a story triggers comparison and narrative generation; FreeNewsAPI detail lookups are limited to indexed article UUIDs and are cached in Supabase.

### Endpoint reference

| Method and path | Purpose |
| --- | --- |
| `GET /health` | Process health check. |
| `GET /api/ready` | Database readiness check; returns `503` when unavailable. |
| `GET /api/stats` | Read cached aggregate counts for stories, outlets, articles, claims, and configured news providers. |
| `GET /api/home?segment=initial\|rest\|all` | Read the story feed and trigger refresh when needed. |
| `GET /api/home/status` | Read feed freshness and refresh status. |
| `GET /api/home/more?offset=0` | Read the next cached feed page. |
| `GET /api/topics/:topicId` | Read story metadata and source links. |
| `GET /api/topics/:topicId/comparison` | Generate or read structured source comparison. |
| `GET /api/topics/:topicId/narrative` | Generate or read the reader-facing narrative. |
| `GET /api/sources/freenewsapi/:uuid` | Resolve a FreeNewsAPI UUID and redirect to the publisher article. |
| `POST /api/maintenance/flush-cache` | Remove cache entries older than 24 hours, when the newest homepage cache entry is also over 24 hours old. |
| `POST /api/maintenance/flush-articles` | Prune articles older than 31 days and full-text cache entries older than 7 days. |

---

## Project Structure

```text
app/
├── api/
│   ├── home/                 # Feed, status, and pagination endpoints
│   ├── maintenance/          # Authenticated cleanup endpoints
│   ├── ready/                # Database readiness check
│   ├── sources/              # Publisher URL resolution
│   └── topics/               # Topic metadata, comparison, narrative
└── health/                   # Process health check
lib/mosaic/
├── ai.ts                     # Structured generation and provider fallback
├── db.ts                     # Supabase queries, clustering, and caches
├── fulltext.ts               # FreeNewsAPI details and full-text cache
├── news.ts                   # News-provider clients and normalization
├── pipeline.ts               # Ingestion and story analysis workflows
├── rateLimit.ts              # Per-process request limiter
└── ...                       # Shared configuration, hashing, and types
middleware.ts                 # CORS and browser-origin checks
.env.example                  # Environment-variable template
```

The database migrations are maintained in the web repository under [`supabase/migrations`](https://github.com/pro1943/mosaic/tree/main/supabase/migrations).

---

## Getting Started

### Prerequisites

- Node.js 20.9 or newer
- pnpm
- A Supabase project
- Credentials for the required news and AI providers

### Install and configure

```bash
git clone https://github.com/pro1943/mosaic-api.git
cd mosaic-api
pnpm install
```

Create a local environment file:

```powershell
Copy-Item .env.example .env
```

On macOS or Linux, use `cp .env.example .env`. Set the values described in [Configuration](#configuration) before starting the API.

Apply the database migrations from [`pro1943/mosaic/supabase/migrations`](https://github.com/pro1943/mosaic/tree/main/supabase/migrations) in numeric order before the first feed request. The schema includes the article, topic, feed-cache, analysis-cache, and FreeNewsAPI enrichment tables.

### Run the API

```bash
pnpm dev -- --port 3001
```

The local API is available at [http://localhost:3001](http://localhost:3001). Verify the process and database connection:

```bash
curl http://localhost:3001/health
curl http://localhost:3001/api/ready
```

`/health` checks that the process responds. `/api/ready` checks database availability and returns `503` when the database is unavailable.

### Build and serve

```bash
pnpm typecheck
pnpm build
pnpm start
```

---

## Configuration

Copy `.env.example` and provide credentials through the API host's secret manager in production. Provider keys are used server-side and must not be sent to the web client.

| Variable | Purpose |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-side database access. Keep secret. |
| `GEMINI_API_KEY` | Gemini generation and fallback key. Additional keys may be set as `GEMINI_API_KEY_2` and `_3`. |
| `MOSAIC_AI_PROVIDER` | Set to `groq` to use Groq first; otherwise generation uses Gemini. |
| `GROQ_API_KEY` | Groq key when Groq is selected. Optional rotation keys: `GROQ_API_KEY_2` and `_3`. |
| `GROQ_MODELS` | Optional comma-separated Groq model order. |
| `GEMINI_HOMEPAGE_MODELS` | Optional model chain for story-card generation. |
| `GEMINI_ANALYSIS_MODELS` | Optional model chain for claim, comparison, and narrative generation. |
| `GNEWS_API_KEY` | GNews provider credential. |
| `NEWSDATA_API_KEY` | NewsData provider credential. |
| `CURRENTS_API_KEY` | Currents provider credential. |
| `FREE_NEWS_API_KEY` | FreeNewsAPI credential for headline ingestion and UUID-based article details. |
| `FULLTEXT_ENRICHMENT` | Full-text enrichment is enabled by default; set to `false` to disable it. |
| `CRON_SECRET` | Required in production for maintenance requests. |
| `ALLOWED_ORIGINS` | Optional comma-separated list of additional browser origins allowed by CORS. |

The complete variable template and current model defaults are in [`.env.example`](./.env.example). Provider failures are isolated during ingestion, so missing credentials for one news provider do not prevent the other configured providers from being tried.

---

## Security

- **Keep secrets server-side.** Never commit `.env` files, expose provider keys to the browser, or use the Supabase service-role key outside the API.
- **Protect maintenance routes.** In production, `POST /api/maintenance/flush-cache` and `POST /api/maintenance/flush-articles` require `Authorization: Bearer <CRON_SECRET>` or an `x-cron-secret` header.
- **Understand the CORS boundary.** Localhost and Mosaic Vercel origins are allowed by default. Add other web origins through `ALLOWED_ORIGINS`. CORS is a browser control, not authentication.
- **Respect analysis rate limits.** Comparison and narrative endpoints each allow five requests per minute per client IP per API process. The limiter is in memory; multiple deployed instances each maintain their own window.
- **Use HTTPS in production.** Configure secrets in the deployment platform and restrict database access to the server-side service role.

---

## How to Contribute

There is no separate contribution guide in this repository yet. For a proposed change, open an issue before substantial work, then submit a focused pull request with a concise description and validation evidence.

For code changes, run:

```bash
pnpm typecheck
pnpm build
```

If a change requires a database schema update, include the corresponding migration in the companion web repository and document its deployment order.

---

## What's Next

These are proposed directions, not release commitments. Priorities may change as the service and its operational needs evolve.

- **Build an automated test baseline:** Cover API contracts, partial news-provider failures, cache behavior, full-text enrichment fallback, and Groq-to-Gemini failover.
- **Improve production resilience:** Consider shared rate limiting and stronger coordination/backoff for deployments running multiple API instances.
- **Expand operational visibility:** Track provider availability, latency, enrichment/cache hit rates, and AI fallback outcomes to make failures easier to diagnose.
- **Publish the API contract:** Add versioned endpoint schemas and example responses so frontend changes can be validated against stable contracts.

---

## License

Original project code is licensed under the [MIT License](./LICENSE). Third-party libraries, media, and trademarks remain subject to their respective licenses and terms.

---

## Acknowledgements

Mosaic API builds on [Next.js](https://nextjs.org/), [Supabase](https://supabase.com/), [Google GenAI](https://ai.google.dev/gemini-api/docs), [Zod](https://zod.dev/), and the news and AI services listed above. Thanks to the teams maintaining these tools and APIs.

---

## Author

Maintained by [Pro1943](https://github.com/pro1943).
