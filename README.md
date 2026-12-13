# 17track-web

Web interface for tracking parcels using the 17Track API.

## Requirements

- Bun 1+
- 17Track API token (get from https://api.17track.net/)

## Setup

Create `.env.local` with your API token:

```bash
SEVENTEENTRACK_TOKEN=your_api_token_here
```

Install dependencies:

```bash
bun install
```

## Development

```bash
bun run dev         # Start development server on http://localhost:3000
bun run type-check  # Check TypeScript types
bun run lint        # Run linter
bun run format      # Format code
```

## Production

```bash
bun run build  # Build for production
bun start      # Start production server
```

## Docker

```bash
# Using docker-compose
docker-compose up -d

# Manual build and run
docker build -t 17track-web .
docker run -p 3000:3000 -e SEVENTEENTRACK_TOKEN=your_token 17track-web
```

## Tech Stack

- Next.js 15 with App Router
- React 19
- TypeScript
- Tailwind CSS 4
- IndexedDB for client-side caching

## How it works

The application proxies requests to the 17Track API through Next.js API routes to keep your API token server-side. Package data is cached in IndexedDB for 30 minutes to reduce API calls.
