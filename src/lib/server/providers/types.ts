import type { PackageStatusName } from '@/lib/status';

export interface TrackingRequest {
  trackingNumber: string;
  /** 17Track carrier code, as listed in src/lib/carriers.json */
  carrier: number;
  /** Extra fields from the Add Package dialog, e.g. postal_code or phone_number_last_4 */
  params: Record<string, string>;
  /** When the parcel was added (ISO 8601) */
  createdAt: string;
}

export interface ProviderEvent {
  /**
   * When it happened: ISO 8601 with an offset or Z, never a bare local time.
   * Leave it out if the carrier only tells the current state and not since when. The event is then
   * stored with the time it was first seen, and again only after something else was reported.
   */
  time?: string;
  description: string;
  location?: string;
}

export interface TrackingResult {
  status: PackageStatusName;
  /** Newest first. Return everything the carrier gives you; known events are skipped. */
  events: ProviderEvent[];
}

export interface TrackingProvider {
  /** Stored in the database, so never change it once parcels use it */
  id: string;
  /** 17Track carrier codes this provider takes over, or 'any' */
  carriers: readonly number[] | 'any';
  /** Optional narrower check, e.g. the number's format or a parameter it needs */
  supports?(request: Omit<TrackingRequest, 'createdAt'>): boolean;
  /** Time between checks. Defaults to POLL_INTERVAL_MINUTES. */
  pollIntervalMs?: number;
  /**
   * Fetches the parcel's current state from the carrier.
   * Returns null if the carrier doesn't know the number (yet).
   * Throws on any other problem; the check is then retried with increasing delays.
   */
  track(request: TrackingRequest, signal: AbortSignal): Promise<TrackingResult | null>;
}
