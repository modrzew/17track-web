# Tracking providers

A provider tracks parcels directly with a carrier instead of through 17Track. The rest (storage,
scheduling, retries, notifications, moving parcels out of 17Track) is handled for you.

## Adding one

1. Create `src/lib/server/providers/<id>.ts` exporting a `TrackingProvider` (see `types.ts`).
2. Add it to the `providers` array in `index.ts`.

```ts
import type { TrackingProvider } from './types';

export const exampleProvider: TrackingProvider = {
  id: 'example',
  carriers: [100001], // 17Track codes: "key" in src/lib/carriers.json
  supports: ({ trackingNumber }) => /^\d{24}$/.test(trackingNumber), // optional

  async track({ trackingNumber }, signal) {
    const url = `https://api.example.com/track/${encodeURIComponent(trackingNumber)}`;
    const response = await fetch(url, { signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    return {
      status: 'InTransit', // mapped from data
      events: data.events.map(/* { time, description, location } */),
    };
  },
};
```

## Before you add it to `index.ts`

**Registering a provider moves real parcels.** The next time the app is opened, every 17Track parcel
the provider accepts is copied here and deleted from 17Track. That can't be undone, and adding a
parcel to 17Track again costs quota. So test `track()` against a real tracking number first, and use
`supports()` to turn down numbers it can't handle, such as ones that lack a postcode it needs.

## Rules for `track()`

- Return `null` if the carrier doesn't know the number. That is normal for new parcels.
- Throw on every other problem: HTTP errors, rate limits, unexpected responses. The parcel keeps its
  last known state and is retried after 1, 2, 4... intervals, up to 6 hours apart.
- Return the full history, newest first. Events are identified by time, description and location, so
  keep those stable between calls. A changed description shows up as a new event and notifies.
- Event times need a UTC offset or `Z`. Convert the carrier's local times yourself.
- If the carrier only tells the current state and not since when, return it as one event without a
  `time`. It is stored with the time it was first seen. Never use the current time yourself: every
  check would add an event and notify.
- Pass `signal` to `fetch`. A check is abandoned after 30 seconds.
- Only return `Delivered` when the parcel has reached the recipient, because checking stops then. It
  also stops after 30 days without a new event.
- Don't use module-level state: Next.js may load the module more than once.

## Trying it out

`bun run test` covers the infrastructure. With `ENABLE_DUMMY_TRACKER=true`, adding a parcel numbered
`DUMMY-1` (any carrier) shows the whole flow, including notifications, in about 8 minutes.
