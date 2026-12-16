import type {
  ApiResponse,
  ChangeInfoResponse,
  GetTrackInfoResponse,
  GetTrackListResponse,
  RegisterTrackingResponse,
  TrackListItem,
} from '@/lib/types';

const API_VERSION = 'v2.4';
const TIMEOUT_MS = 30_000;
const NOT_REGISTERED = -18019902;
export const ALREADY_REGISTERED = -18019901;

/** Most numbers 17Track accepts per call, and the size of a list page */
export const BATCH_SIZE = 40;

export class SeventeenTrackError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message);
    this.name = 'SeventeenTrackError';
  }
}

export function is17TrackConfigured(): boolean {
  return Boolean(process.env.SEVENTEENTRACK_TOKEN);
}

/** Returns 17Track's response as is, including responses with a non-zero `code`. */
export async function call17Track<T>(endpoint: string, body: unknown): Promise<ApiResponse<T>> {
  const baseUrl = process.env.SEVENTEENTRACK_API_URL || 'https://api.17track.net';
  const response = await fetch(`${baseUrl}/track/${API_VERSION}/${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      '17token': process.env.SEVENTEENTRACK_TOKEN || '',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new SeventeenTrackError(
      `HTTP ${response.status}: ${response.statusText}`,
      response.status
    );
  }
  return response.json();
}

async function getData<T>(endpoint: string, body: unknown): Promise<ApiResponse<T>> {
  const result = await call17Track<T>(endpoint, body);
  if (result.code !== 0) {
    throw new SeventeenTrackError(result.msg || `17Track error ${result.code}`, 502);
  }
  return result;
}

/**
 * Every parcel registered with 17Track, across all pages. The parameter is `page_no`: 17Track's
 * v2.4 docs don't mention the `page` that /api/packages and /api/active-packages send.
 */
export async function listAll17TrackParcels(): Promise<TrackListItem[]> {
  const items = new Map<string, TrackListItem>();

  for (let pageNo = 1; ; pageNo++) {
    const result = (await getData<GetTrackListResponse>('gettracklist', {
      page_no: pageNo,
    })) as ApiResponse<GetTrackListResponse> & { page?: { page_total?: number } };

    const sizeBefore = items.size;
    for (const item of result.data.accepted ?? []) {
      items.set(`${item.number}/${item.carrier}`, item);
    }

    const pageTotal = result.page?.page_total ?? 1;
    if (pageNo >= pageTotal) return [...items.values()];
    if (items.size === sizeBefore) {
      console.warn(
        `17Track returned nothing new on page ${pageNo} of ${pageTotal}, stopping there`
      );
      return [...items.values()];
    }
  }
}

/** Looks up one parcel. Unlike getTrackInfo, this includes parcels without tracking info yet. */
export async function find17TrackParcel(number: string): Promise<TrackListItem | undefined> {
  const { data } = await getData<GetTrackListResponse>('gettracklist', { number });
  return data.accepted?.find(item => item.number === number);
}

export async function getTrackInfo(
  parcels: Array<{ number: string; carrier?: number }>
): Promise<GetTrackInfoResponse> {
  return (await getData<GetTrackInfoResponse>('gettrackinfo', parcels)).data;
}

/** Deletes up to BATCH_SIZE parcels and returns the numbers that are now gone. */
export async function deleteFrom17Track(
  parcels: Array<{ number: string; carrier?: number }>
): Promise<Set<string>> {
  const { data } = await getData<ChangeInfoResponse>('deletetrack', parcels);
  return new Set([
    ...(data.accepted ?? []).map(item => item.number),
    ...(data.rejected ?? [])
      .filter(item => item.error.code === NOT_REGISTERED)
      .map(item => item.number),
  ]);
}

export async function registerWith17Track(parcel: {
  number: string;
  carrier: number;
  tag?: string | null;
  params?: Record<string, unknown>;
}): Promise<ApiResponse<RegisterTrackingResponse>> {
  const payload: Record<string, unknown> = { number: parcel.number, carrier: parcel.carrier };
  if (parcel.tag) payload.tag = parcel.tag;

  const specialTrackingInfo: Record<string, string> = {};
  for (const [key, value] of Object.entries(parcel.params ?? {})) {
    if (value === undefined || value === '') continue;
    if (key === 'postal_code') {
      // postal_code in additional-params.json → destination_postal_code in API
      payload.destination_postal_code = value;
    } else if (key === 'number_type' || key === 'parameter') {
      specialTrackingInfo[key] = String(value);
    } else {
      payload[key] = value;
    }
  }
  if (Object.keys(specialTrackingInfo).length > 0) {
    payload.special_tracking_info = specialTrackingInfo;
  }

  // Field names only: the values include phone numbers and postal codes
  console.log(`Registering ${parcel.number} with 17Track: ${Object.keys(payload).join(', ')}`);
  return call17Track<RegisterTrackingResponse>('register', [payload]);
}

// Extra fields that describe the parcel itself, named the same here and at 17Track
const PARCEL_FIELDS = [
  'destination_country',
  'phone_number',
  'phone_number_last_4',
  'cpf_or_cnpj',
  'ship_date',
] as const;

/** The reverse of registerWith17Track's mapping: the extra fields stored with a parcel. */
export function extractParams(item: TrackListItem): Record<string, string> {
  const params: Record<string, string> = {};
  for (const field of PARCEL_FIELDS) {
    if (item[field]) params[field] = item[field];
  }
  if (item.destination_postal_code) params.postal_code = item.destination_postal_code;
  if (item.special_tracking_info?.number_type) {
    params.number_type = item.special_tracking_info.number_type;
  }
  if (item.special_tracking_info?.parameter) {
    params.parameter = item.special_tracking_info.parameter;
  }
  return params;
}

/**
 * The params that stay valid under another carrier. Others, such as number_type or client_code,
 * only mean something to the carrier they were entered for.
 */
export function keepParcelParams(params: Record<string, string>): Record<string, string> {
  const kept: readonly string[] = ['postal_code', ...PARCEL_FIELDS];
  return Object.fromEntries(Object.entries(params).filter(([key]) => kept.includes(key)));
}
