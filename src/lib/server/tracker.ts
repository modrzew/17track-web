import type { PackageStatusName } from '@/lib/status';
import { transaction } from './db';
import { flushNotifications, queueNotification } from './notifications';
import {
  deleteImportedEventsSince,
  getLastStoredEvent,
  getParcel,
  insertEvents,
  listEvents,
  recordFailure,
  recordSuccess,
  type Parcel,
  type ParcelEvent,
} from './parcels';
import { getProvider } from './providers';
import type { TrackingProvider, TrackingResult } from './providers/types';
import { singleton } from './singleton';

const CHECK_TIMEOUT_MS = 30_000;
const MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_POLL_MINUTES = 15;

function getPollInterval(provider: TrackingProvider | undefined): number {
  const minutes = Number(process.env.POLL_INTERVAL_MINUTES) || DEFAULT_POLL_MINUTES;
  return provider?.pollIntervalMs ?? minutes * 60 * 1000;
}

async function fetchResult(
  parcel: Parcel,
  provider: TrackingProvider | undefined
): Promise<TrackingResult | null> {
  if (!provider) throw new Error(`Provider "${parcel.provider}" is not available`);

  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  // Raced as well as passed on, in case a provider doesn't use the signal
  const timeout = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Carrier took too long to respond')));
  });
  return Promise.race([
    provider.track(
      {
        trackingNumber: parcel.trackingNumber,
        carrier: parcel.carrier,
        params: parcel.params,
        createdAt: parcel.createdAt,
      },
      signal
    ),
    timeout,
  ]);
}

/** Validates a provider's events, dates those without a time and puts them oldest first. */
function normalizeEvents(parcel: Parcel, result: TrackingResult | null): ParcelEvent[] {
  const last = getLastStoredEvent(parcel.trackingNumber, parcel.provider);
  return (result?.events ?? [])
    .map(event => {
      const description = event.description.trim();
      const location = event.location?.trim() ?? '';
      if (event.time === undefined) {
        // Keeping the time of an unchanged event makes it a known one
        const unchanged = last?.description === description && last.location === location;
        const occurredAt = unchanged ? last.occurredAt : new Date().toISOString();
        return { occurredAt, description, location };
      }

      const time = new Date(event.time);
      if (isNaN(time.getTime())) throw new Error(`Invalid event time "${event.time}"`);
      return { occurredAt: time.toISOString(), description, location };
    })
    .reverse()
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

function store(
  parcel: Parcel,
  result: TrackingResult | null,
  events: ParcelEvent[],
  pollInterval: number
): void {
  transaction(() => {
    const current = getParcel(parcel.trackingNumber);
    // Deleted or moved to another carrier while the check was running
    if (!current || current.provider !== parcel.provider || current.carrier !== parcel.carrier) {
      return;
    }

    if (events.length > 0) {
      deleteImportedEventsSince(current.trackingNumber, events[0].occurredAt);
    }
    const newEvents = insertEvents(current.trackingNumber, current.provider, events);
    const latestEvent = listEvents(current.trackingNumber)[0];

    // Carriers forget old numbers, so "not found" only counts if there was never any history
    let status: PackageStatusName =
      result && (result.status !== 'NotFound' || !latestEvent) ? result.status : current.status;
    const now = Date.now();
    const lastActivity = new Date(latestEvent?.occurredAt ?? current.createdAt).getTime();
    if (status !== 'Delivered' && now - lastActivity > STALE_AFTER_MS) status = 'Expired';

    const finished = status === 'Delivered' || status === 'Expired';
    recordSuccess(current.trackingNumber, {
      status,
      checkedAt: new Date(now).toISOString(),
      nextCheckAt: finished ? null : new Date(now + pollInterval).toISOString(),
    });

    // The first check only fills in what had already happened
    if (current.lastCheckedAt && (newEvents.length > 0 || status !== current.status)) {
      queueNotification(current, status, newEvents);
    }
  });
}

async function runCheck(trackingNumber: string): Promise<void> {
  const parcel = getParcel(trackingNumber);
  if (!parcel) return;

  const provider = getProvider(parcel.provider);
  const pollInterval = getPollInterval(provider);
  try {
    const result = await fetchResult(parcel, provider);
    store(parcel, result, normalizeEvents(parcel, result), pollInterval);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const delay = Math.min(pollInterval * 2 ** parcel.failureCount, MAX_RETRY_DELAY_MS);
    recordFailure(parcel, message, new Date(Date.now() + delay).toISOString());
    console.error(`Checking ${trackingNumber} (${parcel.provider}) failed: ${message}`);
    return;
  }
  void flushNotifications();
}

/** Asks the provider for news and stores it. Concurrent calls for a parcel share one check. */
export function checkParcel(trackingNumber: string): Promise<void> {
  const running = singleton('checks', () => new Map<string, Promise<void>>());
  let check = running.get(trackingNumber);
  if (!check) {
    check = runCheck(trackingNumber).finally(() => running.delete(trackingNumber));
    running.set(trackingNumber, check);
  }
  return check;
}

/**
 * Waits for checks so that a response can include their results. Slow ones continue in the
 * background once the time is up.
 */
export async function waitBriefly(checks: Promise<void>, waitMs = 5000): Promise<void> {
  await Promise.race([
    checks.catch(error => console.error('Checking parcels failed:', error)),
    new Promise<void>(resolve => setTimeout(resolve, waitMs)),
  ]);
}
