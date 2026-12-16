import { NextRequest, NextResponse } from 'next/server';
import { clearLeftoverCopy } from '@/lib/server/handover';
import { createParcel, getParcel, listParcels } from '@/lib/server/parcels';
import { findProvider } from '@/lib/server/providers';
import { errorResponse, okResponse, toTrackListItem } from '@/lib/server/responses';
import {
  ALREADY_REGISTERED,
  call17Track,
  is17TrackConfigured,
  registerWith17Track,
} from '@/lib/server/seventeenTrack';
import { checkParcel, waitBriefly } from '@/lib/server/tracker';
import type { ApiResponse, GetTrackListResponse } from '@/lib/types';

async function fetch17TrackList(
  page: number,
  pageSize: number
): Promise<ApiResponse<GetTrackListResponse>> {
  if (!is17TrackConfigured()) return { code: 0, data: { accepted: [] } };

  // Default: get packages from last 7 days
  const now = Date.now();
  const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

  return call17Track<GetTrackListResponse>('gettracklist', {
    page,
    page_size: pageSize,
    created_at_min: Math.floor(sevenDaysAgo / 1000).toString(),
    created_at_max: Math.floor(now / 1000).toString(),
  });
}

// GET /api/packages - List packages: our own (on the first page) followed by 17Track's
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const page = parseInt(searchParams.get('page') || '1');
    const pageSize = parseInt(searchParams.get('page_size') || '40');

    let remote: ApiResponse<GetTrackListResponse> | undefined;
    let failure: unknown;
    try {
      remote = await fetch17TrackList(page, pageSize);
    } catch (error) {
      failure = error;
    }

    // Read after 17Track has answered, so a parcel being moved meanwhile can't be missing from both
    const ownItems = page === 1 ? listParcels().map(toTrackListItem) : [];

    if (remote?.code !== 0) {
      if (ownItems.length > 0) return okResponse({ accepted: ownItems, partial: true });
      if (!remote) throw failure;
      return NextResponse.json(remote);
    }

    const ownNumbers = new Set(ownItems.map(item => item.number));
    const remoteItems = remote.data?.accepted ?? [];
    return NextResponse.json({
      ...remote,
      data: {
        ...remote.data,
        accepted: [...ownItems, ...remoteItems.filter(item => !ownNumbers.has(item.number))],
      },
    });
  } catch (error) {
    return errorResponse(error, 'Failed to fetch packages');
  }
}

// POST /api/packages - Add a package: to our own tracker if a provider supports it, else to 17Track
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { number, carrier, tag, ...params } = body;

    if (!number || !carrier) {
      return NextResponse.json(
        { error: 'Missing required fields: number, carrier' },
        { status: 400 }
      );
    }

    if (getParcel(number)) {
      const error = { code: ALREADY_REGISTERED, message: `${number} is already being tracked.` };
      return okResponse({ accepted: [], rejected: [{ number, error }] });
    }

    const provider = findProvider({ trackingNumber: number, carrier, params });
    if (!provider) {
      return NextResponse.json(await registerWith17Track({ number, carrier, tag, params }));
    }

    createParcel({
      trackingNumber: number,
      carrier,
      provider: provider.id,
      title: tag,
      params,
      // It may have been registered there before, which a sync hasn't picked up yet
      on17Track: is17TrackConfigured(),
    });
    await Promise.all([clearLeftoverCopy(number), waitBriefly(checkParcel(number))]);
    return okResponse({ accepted: [{ number, carrier }], rejected: [] });
  } catch (error) {
    return errorResponse(error, 'Failed to register package');
  }
}
