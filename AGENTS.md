# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a Next.js 15 web application for tracking parcels. Carriers with a built-in provider are tracked by the server itself (SQLite, background polling, ntfy notifications); all others go through the 17Track API. It features a client-side React application with server-side API routes, IndexedDB caching, and a responsive UI with Tailwind CSS.

## Development Commands

```bash
# Development server (uses Turbopack)
# Note: Automatically downloads carriers.json before starting
bun run dev

# Production build
# Note: Automatically downloads carriers.json before building
bun run build

# Start production server
bun start

# Lint the codebase
bun run lint

# Type check
bun run type-check

# Run tests
bun run test

# Format code
bun run format

# Check code formatting
bun run format:check
```

## Before Committing

Always run formatting and linting before committing changes:

```bash
bun run format && bun run lint && bun run type-check
```

## Docker

```bash
# Build and run with docker-compose
docker-compose up -d

# Build Docker image manually
docker build -t 17track-web .

# Run with environment variables
docker run -p 3000:3000 -e SEVENTEENTRACK_TOKEN=your_token -v tracker-data:/app/data 17track-web
```

## Architecture

### Tech Stack
- **Framework**: Next.js 15.5.4 with App Router
- **Runtime**: React 19.1.0
- **Styling**: Tailwind CSS 4
- **Build Tool**: Turbopack
- **TypeScript**: Strict mode enabled
- **Database**: SQLite through `node:sqlite`, which works in both Node (`next dev`) and Bun (production)

### Project Structure

```
src/
├── instrumentation.ts      # Starts the background scheduler with the server
├── app/                    # Next.js App Router pages
│   ├── page.tsx           # Main home page (client component)
│   ├── [trackingNumber]/  # Dynamic route for direct package links
│   └── api/               # API routes (our own tracker + proxy to 17Track)
├── components/            # React components
├── hooks/                 # Custom React hooks
│   ├── usePackages.ts    # Package list management
│   ├── usePackageDetails.ts  # Individual package details
│   └── useCarriers.ts    # Carrier data access
├── lib/
│   ├── api/
│   │   └── track17.ts    # 17Track API client (rate-limited)
│   ├── cache/
│   │   ├── storage.ts    # IndexedDB operations
│   │   └── ttl.ts        # Cache freshness logic (30 min TTL)
│   ├── server/           # Server-only code, never import from components or hooks
│   │   ├── providers/    # Built-in carriers; read README.md there before adding one
│   │   ├── db.ts         # SQLite connection and schema migrations
│   │   ├── parcels.ts    # All queries for parcels and their events
│   │   ├── tracker.ts    # Checks one parcel and stores the result
│   │   ├── scheduler.ts  # Runs due checks every minute
│   │   ├── notifications.ts  # ntfy outbox
│   │   ├── handover.ts   # Moves parcels between 17Track and our tracker
│   │   └── seventeenTrack.ts # Server-side 17Track client
│   ├── status.ts         # Maps 17Track status names to PackageStatus
│   └── types.ts          # TypeScript type definitions
```

### Data Flow

1. **Package List**: `usePackages` hook → shows IndexedDB cache → always fetches `/api/packages`, which merges our parcels with 17Track's → calls `/api/packages/sync`
2. **Package Details**: `usePackageDetails` hook → shows IndexedDB cache → fetches from `/api/packages/[trackingNumber]` if it's one of our own parcels or the cache is older than 30 min
3. **API Proxying**: All 17Track API calls go through Next.js API routes to keep the API token server-side
4. **Rate Limiting**: Client-side rate limiter enforces ~3 requests/second to 17Track API

### Built-in Tracking

- **Which tracker**: `findProvider()` decides by carrier and tracking number. A parcel is in our database or at 17Track, not both; `on_17track` marks a copy at 17Track that still has to be deleted
- **Adding**: `POST /api/packages` stores supported parcels in SQLite and never registers them with 17Track. It also deletes any copy already there
- **Changing the carrier**: can move a parcel either way. Title and parcel-level fields (postcode, phone, ...) are kept, history and carrier-specific fields are not
- **Moving**: `POST /api/packages/sync` runs when the app is opened. It copies supported parcels and their history here first, then deletes them from 17Track
- **Checking**: the scheduler picks parcels whose `next_check_at` has passed, one at a time per provider. Failures back off up to 6 hours. Delivered parcels and those without news for 30 days are no longer checked
- **Notifying**: updates are queued in the same transaction that stores them, then sent to ntfy and retried for 24 hours. A parcel's first check never notifies
- **Process-wide state** goes through `singleton()`, because Next.js bundles `instrumentation.ts` and the routes separately
- **Schema changes**: append to `MIGRATIONS` in `db.ts`, never edit an existing entry

### Key Architecture Patterns

- **Cache-first strategy**: Always load from IndexedDB immediately, then refresh from the API
- **Optimistic UI**: Display cached data instantly while fetching updates in the background
- **API token security**: 17Track API token stored in `.env.local` and only accessed server-side
- **Client-side state**: URL reflects selected package (e.g., `/AB123456789US`) with browser history support
- **Single-page navigation**: Uses `window.history.pushState()` to update URL without page reload

### State Management

- No external state library; uses React hooks (`useState`, `useEffect`, `useCallback`)
- Package data persisted in IndexedDB via `packageStorage` singleton
- State flows from hooks to components via props

### API Integration

API routes answer from our database for parcels we track ourselves, in 17Track's response format plus a `provider` field. For all others they proxy to 17Track (server-side):
- `GET /api/packages` → `POST /track/v2.4/gettracklist`
- `POST /api/packages` → `POST /track/v2.4/register`
- `POST /api/packages/sync` → moves supported parcels out of 17Track
- `GET /api/packages/[trackingNumber]` → `POST /track/v2.4/gettrackinfo` (`?refresh=1` checks our own parcels with the carrier first)
- `PATCH /api/packages/[trackingNumber]` → `POST /track/v2.4/changeinfo` (title) or `changecarrier`
- `DELETE /api/packages/[trackingNumber]` → `POST /track/v2.4/deletetrack`
- `GET /api/active-packages` → all undelivered packages in a simplified format

All API routes handle authentication via `SEVENTEENTRACK_TOKEN` environment variable.

### Type System

Key types are centralized in `src/lib/types.ts`:
- `Package`: Basic package info for list view
- `PackageDetails`: Extended with full tracking history
- `TrackingEvent`: Individual status update event
- `PackageStatus`: Enum for delivery states

## Environment Variables

Required in `.env.local` (see `.env.example` for template):
```bash
# Required: 17Track API token (get from https://api.17track.net/)
SEVENTEENTRACK_TOKEN=your_api_token_here

# Optional: Carriers data URL (defaults to 17Track's CDN)
CARRIERS_URL=https://res.17track.net/asset/carrier/info/apicarrier.all.json
```

`.env.example` also lists the optional settings for built-in tracking: database path, polling interval, ntfy and the dummy tracker.

For Docker deployments, set `SEVENTEENTRACK_TOKEN` as an environment variable and mount a volume at `/app/data`. The `CARRIERS_URL` is only used at build time.

## Path Aliases

TypeScript path alias: `@/*` maps to `./src/*`

Example: `import { usePackages } from '@/hooks/usePackages';`

## Important Implementation Notes

- **Pre-commit checks**: Always run `bun run format && bun run lint && bun run type-check` before committing
- **Turbopack**: All build commands use `--turbopack` flag
- **Strict TypeScript**: `strict: true` in tsconfig.json - all code must be properly typed
- **IndexedDB**: Only available client-side; check `typeof window !== 'undefined'`
- **Carrier data**: Managed via `src/lib/carriers.json`
  - Stub file (empty array) committed to repo for type checking
  - Auto-populated with 1000+ carriers via `scripts/download-carriers.js` during dev/build (predev/prebuild hooks)
  - Downloads from 17Track's CDN (configurable via `CARRIERS_URL` env var)
  - App gracefully handles empty carriers array (e.g., during CI or before first download)
- **React 19**: Uses latest React features; ensure compatibility when adding dependencies
- **Standalone build**: `output: 'standalone'` in next.config.ts for optimal Docker images

## Styling Conventions

- Uses Tailwind CSS utility classes
- Responsive design with mobile-first approach
- Dark mode not currently implemented
- SVG icons extracted to named components (per user preferences in ~/.claude/CLAUDE.md)

