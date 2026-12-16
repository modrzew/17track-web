import type { PackageStatusName } from '@/lib/status';
import { getDb, transaction } from './db';

/** `source` of events copied from 17Track when a parcel was moved over */
export const IMPORTED_SOURCE = '17track';

export interface Parcel {
  trackingNumber: string;
  carrier: number;
  provider: string;
  title: string | null;
  params: Record<string, string>;
  status: PackageStatusName;
  createdAt: string;
  lastCheckedAt: string | null;
  nextCheckAt: string | null;
  failureCount: number;
  lastError: string | null;
  on17Track: boolean;
}

export interface ParcelEvent {
  occurredAt: string;
  description: string;
  location: string;
}

export interface ParcelWithLatestEvent extends Parcel {
  latestEvent: ParcelEvent | null;
}

export interface NewParcel {
  trackingNumber: string;
  carrier: number;
  provider: string;
  title?: string | null;
  params?: Record<string, string>;
  status?: PackageStatusName;
  createdAt?: string;
  on17Track?: boolean;
  importedEvents?: ParcelEvent[];
}

interface ParcelRow {
  tracking_number: string;
  carrier: number;
  provider: string;
  title: string | null;
  params: string;
  status: PackageStatusName;
  created_at: string;
  last_checked_at: string | null;
  next_check_at: string | null;
  failure_count: number;
  last_error: string | null;
  on_17track: number;
  event_at?: string | null;
  event_description?: string | null;
  event_location?: string | null;
}

function toParcel(row: ParcelRow): Parcel {
  return {
    trackingNumber: row.tracking_number,
    carrier: row.carrier,
    provider: row.provider,
    title: row.title,
    params: JSON.parse(row.params),
    status: row.status,
    createdAt: row.created_at,
    lastCheckedAt: row.last_checked_at,
    nextCheckAt: row.next_check_at,
    failureCount: row.failure_count,
    lastError: row.last_error,
    on17Track: row.on_17track === 1,
  };
}

export function getParcel(trackingNumber: string): Parcel | null {
  const row = getDb()
    .prepare('SELECT * FROM parcels WHERE tracking_number = ?')
    .get(trackingNumber) as ParcelRow | undefined;
  return row ? toParcel(row) : null;
}

export function listParcels(): ParcelWithLatestEvent[] {
  const rows = getDb()
    .prepare(
      `SELECT p.*, e.occurred_at AS event_at, e.description AS event_description,
              e.location AS event_location
       FROM parcels p
       LEFT JOIN events e ON e.id = (
         SELECT id FROM events WHERE tracking_number = p.tracking_number
         ORDER BY occurred_at DESC, id DESC LIMIT 1
       )
       ORDER BY p.created_at DESC`
    )
    .all() as unknown as ParcelRow[];

  return rows.map(row => ({
    ...toParcel(row),
    latestEvent: row.event_at
      ? {
          occurredAt: row.event_at,
          description: row.event_description ?? '',
          location: row.event_location ?? '',
        }
      : null,
  }));
}

export function listDueParcels(now: string): Parcel[] {
  const rows = getDb()
    .prepare('SELECT * FROM parcels WHERE next_check_at <= ? ORDER BY next_check_at')
    .all(now) as unknown as ParcelRow[];
  return rows.map(toParcel);
}

/** Newest first */
export function listEvents(trackingNumber: string): ParcelEvent[] {
  const rows = getDb()
    .prepare(
      `SELECT occurred_at, description, location FROM events
       WHERE tracking_number = ? ORDER BY occurred_at DESC, id DESC`
    )
    .all(trackingNumber) as Array<{ occurred_at: string; description: string; location: string }>;
  return rows.map(row => ({
    occurredAt: row.occurred_at,
    description: row.description,
    location: row.location,
  }));
}

/** The event that was stored last for a source, or null if there is none */
export function getLastStoredEvent(trackingNumber: string, source: string): ParcelEvent | null {
  const row = getDb()
    .prepare(
      `SELECT occurred_at AS occurredAt, description, location FROM events
       WHERE tracking_number = ? AND source = ? ORDER BY id DESC LIMIT 1`
    )
    .get(trackingNumber, source) as ParcelEvent | undefined;
  return row ?? null;
}

/** Adds events the parcel doesn't have yet and returns those. Expects oldest first. */
export function insertEvents(
  trackingNumber: string,
  source: string,
  events: ParcelEvent[]
): ParcelEvent[] {
  const insert = getDb().prepare(
    `INSERT OR IGNORE INTO events (tracking_number, source, occurred_at, description, location)
     VALUES (?, ?, ?, ?, ?)`
  );
  return events.filter(
    event =>
      insert.run(trackingNumber, source, event.occurredAt, event.description, event.location)
        .changes > 0
  );
}

/** Removes imported 17Track history that the provider's own history now covers. */
export function deleteImportedEventsSince(trackingNumber: string, since: string): void {
  getDb()
    .prepare('DELETE FROM events WHERE tracking_number = ? AND source = ? AND occurred_at >= ?')
    .run(trackingNumber, IMPORTED_SOURCE, since);
}

/** Creates a parcel that is due for its first check. Delivered parcels are only archived. */
export function createParcel(parcel: NewParcel): void {
  const now = new Date().toISOString();
  const status = parcel.status ?? 'NotFound';

  transaction(() => {
    getDb()
      .prepare(
        `INSERT INTO parcels
           (tracking_number, carrier, provider, title, params, status, created_at, next_check_at,
            on_17track)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        parcel.trackingNumber,
        parcel.carrier,
        parcel.provider,
        parcel.title || null,
        JSON.stringify(parcel.params ?? {}),
        status,
        parcel.createdAt ?? now,
        status === 'Delivered' ? null : now,
        parcel.on17Track ? 1 : 0
      );
    insertEvents(parcel.trackingNumber, IMPORTED_SOURCE, parcel.importedEvents ?? []);
  });
}

export function deleteParcel(trackingNumber: string): void {
  getDb().prepare('DELETE FROM parcels WHERE tracking_number = ?').run(trackingNumber);
}

export function setTitle(trackingNumber: string, title: string): void {
  getDb()
    .prepare('UPDATE parcels SET title = ? WHERE tracking_number = ?')
    .run(title || null, trackingNumber);
}

export function markRemovedFrom17Track(trackingNumber: string): void {
  getDb()
    .prepare('UPDATE parcels SET on_17track = 0 WHERE tracking_number = ?')
    .run(trackingNumber);
}

/** Switches to another built-in provider and starts over: the old history was another carrier's. */
export function changeCarrier(
  trackingNumber: string,
  carrier: number,
  provider: string,
  params: Record<string, string>
): void {
  transaction(() => {
    getDb().prepare('DELETE FROM events WHERE tracking_number = ?').run(trackingNumber);
    getDb()
      .prepare(
        `UPDATE parcels SET carrier = ?, provider = ?, params = ?, status = 'NotFound',
                last_checked_at = NULL, next_check_at = ?, failure_count = 0, last_error = NULL
         WHERE tracking_number = ?`
      )
      .run(carrier, provider, JSON.stringify(params), new Date().toISOString(), trackingNumber);
  });
}

export function recordSuccess(
  trackingNumber: string,
  update: { status: PackageStatusName; checkedAt: string; nextCheckAt: string | null }
): void {
  getDb()
    .prepare(
      `UPDATE parcels SET status = ?, last_checked_at = ?, next_check_at = ?, failure_count = 0,
              last_error = NULL
       WHERE tracking_number = ?`
    )
    .run(update.status, update.checkedAt, update.nextCheckAt, trackingNumber);
}

/** Does nothing if the parcel has moved to another carrier since `parcel` was read. */
export function recordFailure(parcel: Parcel, error: string, nextCheckAt: string): void {
  getDb()
    .prepare(
      `UPDATE parcels SET failure_count = failure_count + 1, last_error = ?, next_check_at = ?
       WHERE tracking_number = ? AND carrier = ?`
    )
    .run(error, nextCheckAt, parcel.trackingNumber, parcel.carrier);
}
