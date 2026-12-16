import { NextResponse } from 'next/server';
import type { TrackInfoDetailed, TrackListItem } from '@/lib/types';
import type { Parcel, ParcelEvent, ParcelWithLatestEvent } from './parcels';
import { SeventeenTrackError } from './seventeenTrack';

// Parcels we track ourselves are returned in 17Track's format, so that API clients
// can handle both kinds the same way.

export function toTrackListItem(parcel: ParcelWithLatestEvent): TrackListItem {
  return {
    number: parcel.trackingNumber,
    carrier: parcel.carrier,
    provider: parcel.provider,
    package_status: parcel.status,
    latest_event_time: parcel.latestEvent?.occurredAt ?? '',
    latest_event_info: parcel.latestEvent?.description ?? '',
    register_time: parcel.createdAt,
    track_time: parcel.lastCheckedAt ?? parcel.createdAt,
    tag: parcel.title,
  };
}

export function toTrackInfo(parcel: Parcel, events: ParcelEvent[]): TrackInfoDetailed {
  return {
    number: parcel.trackingNumber,
    carrier: parcel.carrier,
    provider: parcel.provider,
    package_status: parcel.status,
    register_time: parcel.createdAt,
    track_time: parcel.lastCheckedAt ?? parcel.createdAt,
    tag: parcel.title,
    track_info: {
      tracking: {
        providers: [
          {
            events: events.map(event => ({
              time_utc: event.occurredAt,
              description: event.description,
              location: event.location,
            })),
          },
        ],
      },
    },
  };
}

export function okResponse(data: unknown) {
  return NextResponse.json({ code: 0, data });
}

export function errorResponse(error: unknown, message: string) {
  if (error instanceof SeventeenTrackError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  console.error(`${message}:`, error);
  return NextResponse.json({ error: message }, { status: 500 });
}
