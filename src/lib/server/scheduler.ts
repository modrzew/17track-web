import { flushNotifications } from './notifications';
import { listDueParcels } from './parcels';
import { singleton } from './singleton';
import { checkParcel } from './tracker';

const TICK_MS = 60 * 1000;

/**
 * Checks every parcel that is due and resolves when they are done. Providers run side by side, so
 * a slow carrier only holds up its own parcels. Within a provider, parcels are checked one at a
 * time, so no carrier gets a burst of requests.
 */
export async function checkDueParcels(): Promise<void> {
  const busyProviders = singleton('busyProviders', () => new Set<string>());
  const due = new Map<string, string[]>();
  // Includes parcels due before the middle of this tick and the next. Without that, one due just
  // after a tick would wait for a whole extra one.
  const dueBefore = new Date(Date.now() + TICK_MS / 2).toISOString();
  for (const { provider, trackingNumber } of listDueParcels(dueBefore)) {
    if (busyProviders.has(provider)) continue;
    due.set(provider, [...(due.get(provider) ?? []), trackingNumber]);
  }

  await Promise.all(
    [...due].map(async ([provider, trackingNumbers]) => {
      busyProviders.add(provider);
      try {
        for (const trackingNumber of trackingNumbers) await checkParcel(trackingNumber);
      } finally {
        busyProviders.delete(provider);
      }
    })
  );
}

/** Starts checking parcels in the background. Called once, when the server starts. */
export function startScheduler(): void {
  singleton('scheduler', () => {
    const tick = () => {
      checkDueParcels().catch(error => console.error('Checking parcels failed:', error));
      // Retries notifications that failed earlier
      flushNotifications().catch(error => console.error('Sending notifications failed:', error));
    };
    tick();
    return setInterval(tick, TICK_MS);
  });
}
