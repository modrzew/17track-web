import { NextResponse } from 'next/server';
import { getCarrierName } from '@/lib/server/carrierNames';
import { listParcels } from '@/lib/server/parcels';
import { errorResponse, toTrackListItem } from '@/lib/server/responses';
import { call17Track, is17TrackConfigured } from '@/lib/server/seventeenTrack';
import type { GetTrackListResponse, TrackListItem } from '@/lib/types';

const PAGE_SIZE = 40;

function normalizeTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  return isNaN(date.getTime()) ? timestamp : date.toISOString();
}

async function fetch17TrackItems(): Promise<TrackListItem[]> {
  const now = Date.now();
  const ninetyDaysAgo = now - 90 * 24 * 60 * 60 * 1000;

  const allItems: TrackListItem[] = [];
  let page = 1;

  while (true) {
    const data = await call17Track<GetTrackListResponse>('gettracklist', {
      page,
      page_size: PAGE_SIZE,
      created_at_min: Math.floor(ninetyDaysAgo / 1000).toString(),
      created_at_max: Math.floor(now / 1000).toString(),
    });
    const items = data.data?.accepted ?? [];
    allItems.push(...items);

    if (items.length < PAGE_SIZE) {
      return allItems;
    }

    page++;
  }
}

export async function GET() {
  try {
    const remoteItems = is17TrackConfigured() ? await fetch17TrackItems() : [];

    // Read after 17Track has answered, so a parcel being moved meanwhile can't be missing from both
    const ownItems = listParcels().map(toTrackListItem);
    const ownNumbers = new Set(ownItems.map(item => item.number));
    const allItems = [...ownItems, ...remoteItems.filter(item => !ownNumbers.has(item.number))];

    const activePackages = allItems
      .filter(item => item.package_status !== 'Delivered')
      .map(item => ({
        tracking_number: item.number,
        courier: getCarrierName(item.carrier),
        name: item.tag ?? null,
        status: item.package_status,
        last_update: {
          timestamp: item.latest_event_time ? normalizeTimestamp(item.latest_event_time) : null,
          description: item.latest_event_info || null,
        },
      }));

    return NextResponse.json(activePackages);
  } catch (error) {
    return errorResponse(error, 'Failed to fetch active packages');
  }
}
