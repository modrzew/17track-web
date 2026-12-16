import type { ProviderEvent, TrackingProvider } from './types';
import type { PackageStatusName } from '@/lib/status';

const STEP_MS = 2 * 60 * 1000;

const JOURNEY: Array<{ status: PackageStatusName; description: string; location?: string }> = [
  { status: 'InTransit', description: 'Label created' },
  { status: 'InTransit', description: 'Collected from sender', location: 'Kraków' },
  { status: 'InTransit', description: 'Arrived at sorting centre', location: 'Łódź' },
  { status: 'PickUp', description: 'Ready for pickup', location: 'Warszawa' },
  { status: 'Delivered', description: 'Collected by recipient', location: 'Warszawa' },
];

/**
 * Fake carrier for trying out the app without a real parcel. Enabled by ENABLE_DUMMY_TRACKER.
 * It only takes numbers starting with "DUMMY", so it can never claim a real parcel:
 *   DUMMY-<anything>    moves one step every 2 minutes until delivered
 *   DUMMY-FAIL...       always throws
 *   DUMMY-UNKNOWN...    is never found
 */
export const dummyProvider: TrackingProvider = {
  id: 'dummy',
  carriers: 'any',
  pollIntervalMs: 60 * 1000,

  supports: ({ trackingNumber }) => trackingNumber.startsWith('DUMMY'),

  async track({ trackingNumber, createdAt }) {
    if (trackingNumber.startsWith('DUMMY-FAIL')) throw new Error('Dummy carrier is down');
    if (trackingNumber.startsWith('DUMMY-UNKNOWN')) return null;

    const start = new Date(createdAt).getTime();
    const steps = Math.floor((Date.now() - start) / STEP_MS) + 1;
    const reached = JOURNEY.slice(0, steps);
    const events: ProviderEvent[] = reached.map(({ description, location }, index) => ({
      time: new Date(start + index * STEP_MS).toISOString(),
      description,
      location,
    }));

    return { status: reached[reached.length - 1].status, events: events.reverse() };
  },
};
