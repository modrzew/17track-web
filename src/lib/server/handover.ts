import { toStatusName } from '@/lib/status';
import type {
  ApiResponse,
  ChangeInfoResponse,
  TrackInfoDetailed,
  TrackListItem,
} from '@/lib/types';
import {
  changeCarrier,
  createParcel,
  deleteParcel,
  getParcel,
  markRemovedFrom17Track,
  type Parcel,
  type ParcelEvent,
} from './parcels';
import { findProvider } from './providers';
import { checkDueParcels } from './scheduler';
import {
  ALREADY_REGISTERED,
  BATCH_SIZE,
  call17Track,
  deleteFrom17Track,
  extractParams,
  find17TrackParcel,
  getTrackInfo,
  is17TrackConfigured,
  keepParcelParams,
  listAll17TrackParcels,
  registerWith17Track,
} from './seventeenTrack';
import { singleton } from './singleton';
import { checkParcel, waitBriefly } from './tracker';

function toIsoTime(value: string | null | undefined): string | undefined {
  const time = new Date(value ?? '');
  return isNaN(time.getTime()) ? undefined : time.toISOString();
}

function findProviderFor(item: TrackListItem) {
  return findProvider({
    trackingNumber: item.number,
    carrier: item.carrier,
    params: extractParams(item),
  });
}

/** 17Track's history for a parcel, oldest first */
function toImportedEvents(item: TrackListItem, info: TrackInfoDetailed | undefined): ParcelEvent[] {
  const reported = (info?.track_info?.tracking?.providers ?? []).flatMap(
    provider => provider.events ?? []
  );
  if (reported.length === 0) {
    reported.push({ time_iso: item.latest_event_time, description: item.latest_event_info });
  }

  return reported
    .flatMap(event => {
      const occurredAt = toIsoTime(event.time_utc || event.time_iso);
      if (!occurredAt || !event.description) return [];
      return [{ occurredAt, description: event.description, location: event.location ?? '' }];
    })
    .reverse()
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

/**
 * Stores the parcels and their 17Track history here first and only then deletes them there,
 * since deleting can't be undone. If the delete fails, the next sync picks it up again.
 */
async function migrateBatch(items: TrackListItem[]): Promise<string[]> {
  const missing = items.filter(item => !getParcel(item.number));
  const infos =
    missing.length > 0
      ? (await getTrackInfo(missing.map(({ number, carrier }) => ({ number, carrier })))).accepted
      : [];

  const migrated: string[] = [];
  for (const item of missing) {
    const provider = findProviderFor(item);
    // 17Track can list a number twice, under different carriers
    if (!provider || getParcel(item.number)) continue;

    const info = infos?.find(i => i.number === item.number && i.carrier === item.carrier);
    createParcel({
      trackingNumber: item.number,
      carrier: item.carrier,
      provider: provider.id,
      title: item.tag,
      params: extractParams(item),
      status: toStatusName(item.package_status),
      createdAt: toIsoTime(item.register_time),
      on17Track: true,
      importedEvents: toImportedEvents(item, info),
    });
    migrated.push(item.number);
  }

  const gone = await deleteFrom17Track(items.map(({ number, carrier }) => ({ number, carrier })));
  gone.forEach(markRemovedFrom17Track);
  return migrated;
}

async function runMigration(): Promise<string[]> {
  if (!is17TrackConfigured()) return [];

  const supported = (await listAll17TrackParcels()).filter(
    // The second case is a copy that couldn't be deleted when the parcel was moved
    item => findProviderFor(item) || getParcel(item.number)?.on17Track
  );
  const migrated: string[] = [];
  for (let start = 0; start < supported.length; start += BATCH_SIZE) {
    migrated.push(...(await migrateBatch(supported.slice(start, start + BATCH_SIZE))));
  }

  if (migrated.length > 0) {
    console.log(`Moved ${migrated.length} parcel(s) from 17Track: ${migrated.join(', ')}`);
    await waitBriefly(checkDueParcels());
  }
  return migrated;
}

/** Moves every 17Track parcel that a built-in provider supports. Returns the moved numbers. */
export function migrateSupportedParcels(): Promise<string[]> {
  const state = singleton<{ running: Promise<string[]> | null }>('migration', () => ({
    running: null,
  }));
  state.running ??= runMigration().finally(() => {
    state.running = null;
  });
  return state.running;
}

/** Deletes the copy that may still exist at 17Track, under whichever carrier. */
async function deleteLeftoverCopy(trackingNumber: string): Promise<void> {
  const gone = await deleteFrom17Track([{ number: trackingNumber }]);
  if (!gone.has(trackingNumber)) throw new Error(`17Track did not delete ${trackingNumber}`);
  markRemovedFrom17Track(trackingNumber);
}

/** Deletes a parcel we track. Fails if 17Track keeps a copy, as that would bring it back. */
export async function removeParcel(parcel: Parcel): Promise<void> {
  if (parcel.on17Track) await deleteLeftoverCopy(parcel.trackingNumber);
  deleteParcel(parcel.trackingNumber);
}

/**
 * Makes sure 17Track has no copy of a parcel we just started tracking. Never fails: if 17Track
 * can't be reached, the parcel stays flagged and the copy is deleted by a later sync or removal.
 */
export async function clearLeftoverCopy(trackingNumber: string): Promise<void> {
  if (!getParcel(trackingNumber)?.on17Track) return;
  try {
    await deleteLeftoverCopy(trackingNumber);
  } catch (error) {
    const reason = error instanceof Error ? error.message : error;
    console.error(`Could not delete ${trackingNumber} from 17Track, will retry: ${reason}`);
  }
}

/** Takes over a 17Track parcel whose carrier was changed to one we support. */
async function moveFrom17Track(
  item: TrackListItem,
  carrier: number,
  provider: string,
  params: Record<string, string>
): Promise<void> {
  // Without the history, because that came from the wrong carrier
  createParcel({
    trackingNumber: item.number,
    carrier,
    provider,
    title: item.tag,
    params,
    on17Track: true,
  });
  await clearLeftoverCopy(item.number);
}

/** Hands a parcel to 17Track after its carrier was changed to one we don't support. */
async function moveTo17Track(
  parcel: Parcel,
  carrier: number,
  params: Record<string, string>
): Promise<ChangeInfoResponse> {
  const { trackingNumber: number, title: tag } = parcel;
  // Has to happen before registering, because it deletes the number under every carrier
  if (parcel.on17Track) await deleteLeftoverCopy(number);

  const { code, msg, data } = await registerWith17Track({ number, carrier, tag, params });
  if (code !== 0) {
    return { accepted: [], rejected: [{ number, error: { code, message: msg ?? 'Rejected' } }] };
  }
  const error = data.rejected?.[0]?.error;
  if (error && error.code !== ALREADY_REGISTERED) return data;

  deleteParcel(number);
  return { accepted: [{ number, carrier }], rejected: [] };
}

/** Changes a parcel's carrier, moving it between 17Track and our own tracker if needed. */
export async function changeParcelCarrier(
  trackingNumber: string,
  carrier: number
): Promise<ApiResponse<ChangeInfoResponse>> {
  const parcel = getParcel(trackingNumber);
  const item = parcel ? undefined : await find17TrackParcel(trackingNumber);
  const params = keepParcelParams(parcel?.params ?? (item ? extractParams(item) : {}));
  const provider = findProvider({ trackingNumber, carrier, params });

  if (parcel && !provider) {
    return { code: 0, data: await moveTo17Track(parcel, carrier, params) };
  }
  if (parcel && provider) {
    if (parcel.carrier !== carrier) changeCarrier(trackingNumber, carrier, provider.id, params);
  } else if (item && provider) {
    await moveFrom17Track(item, carrier, provider.id, params);
  } else {
    return call17Track('changecarrier', [{ number: trackingNumber, carrier_new: carrier }]);
  }

  await waitBriefly(checkParcel(trackingNumber));
  return { code: 0, data: { accepted: [{ number: trackingNumber, carrier }], rejected: [] } };
}
