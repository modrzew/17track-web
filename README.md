# 17track-web

Web interface for tracking parcels, using built-in carrier integrations where available and the 17Track API for everything else.

## Requirements

- Bun 1.4+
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
bun run test        # Run tests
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
docker run -p 3000:3000 -e SEVENTEENTRACK_TOKEN=your_token -v tracker-data:/app/data 17track-web
```

**Keep `/app/data` on a volume.** It holds the database of parcels tracked by the app itself, and those no longer exist at 17Track. If you mount a host directory instead of a named volume, it must be writable by user ID 1001.

## Tech Stack

- Next.js 15 with App Router
- React 19
- TypeScript
- Tailwind CSS 4
- SQLite for parcels tracked by the app itself
- IndexedDB for client-side caching

## How it works

Each parcel is tracked in one of two ways, depending on its carrier:

- **Built-in provider:** the server stores the parcel in SQLite, checks it with the carrier every 15 minutes and keeps its history. See [the provider guide](src/lib/server/providers/README.md) to add a carrier.
- **17Track:** used for all other carriers. The application proxies requests to the 17Track API through Next.js API routes to keep your API token server-side.

When the app is opened, parcels at 17Track that now have a built-in provider are moved over, along with their history, and deleted from 17Track.

Package data is also cached in IndexedDB, so the app shows something immediately.

### Notifications

Set `NTFY_TOPIC` to get a push notification through [ntfy](https://ntfy.sh) when a parcel with a built-in provider has an update. See `.env.example` for using your own server and other options.
