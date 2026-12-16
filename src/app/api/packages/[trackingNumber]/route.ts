import { NextRequest, NextResponse } from 'next/server';
import {
  changeCarrierOn17Track,
  moveFrom17Track,
  moveTo17Track,
  removeParcel,
} from '@/lib/server/handover';
import { changeCarrier, getParcel, listEvents, setTitle } from '@/lib/server/parcels';
import { findProvider } from '@/lib/server/providers';
import { errorResponse, okResponse, toTrackInfo } from '@/lib/server/responses';
import { call17Track } from '@/lib/server/seventeenTrack';
import { checkParcel, waitBriefly } from '@/lib/server/tracker';

interface RouteContext {
  params: Promise<{ trackingNumber: string }>;
}

// GET /api/packages/[trackingNumber] - Get tracking details
// With ?refresh=1, parcels we track ourselves are checked with the carrier first
export async function GET(request: NextRequest, { params }: RouteContext) {
  try {
    const { trackingNumber } = await params;

    if (getParcel(trackingNumber) && request.nextUrl.searchParams.has('refresh')) {
      await waitBriefly(checkParcel(trackingNumber), 15_000);
    }

    const parcel = getParcel(trackingNumber);
    if (parcel) {
      const info = toTrackInfo(parcel, listEvents(trackingNumber));
      return okResponse({ accepted: [info], rejected: [] });
    }

    return NextResponse.json(await call17Track('gettrackinfo', [{ number: trackingNumber }]));
  } catch (error) {
    return errorResponse(error, 'Failed to fetch package details');
  }
}

// PATCH /api/packages/[trackingNumber] - Update the title ({ carrier, tag }) or the carrier
// ({ carrier }). A new carrier can move the parcel between 17Track and our own tracker.
export async function PATCH(request: NextRequest, { params }: RouteContext) {
  try {
    const { trackingNumber } = await params;
    const { carrier, tag } = await request.json();
    const parcel = getParcel(trackingNumber);

    if (tag !== undefined) {
      if (!parcel) {
        return NextResponse.json(
          await call17Track('changeinfo', [{ number: trackingNumber, carrier, items: { tag } }])
        );
      }
      setTitle(trackingNumber, tag);
      return okResponse({ accepted: [{ number: trackingNumber, carrier }], rejected: [] });
    }

    const provider = findProvider({ trackingNumber, carrier, params: parcel?.params ?? {} });
    if (!provider) {
      return parcel
        ? okResponse(await moveTo17Track(parcel, carrier))
        : NextResponse.json(await changeCarrierOn17Track(trackingNumber, carrier));
    }

    if (!parcel) {
      await moveFrom17Track(trackingNumber, carrier, provider.id);
    } else if (parcel.carrier !== carrier) {
      changeCarrier(trackingNumber, carrier, provider.id);
    }
    await waitBriefly(checkParcel(trackingNumber));
    return okResponse({ accepted: [{ number: trackingNumber, carrier }], rejected: [] });
  } catch (error) {
    return errorResponse(error, 'Failed to update package info');
  }
}

// DELETE /api/packages/[trackingNumber] - Delete package
export async function DELETE(request: NextRequest, { params }: RouteContext) {
  try {
    const { trackingNumber } = await params;
    const parcel = getParcel(trackingNumber);

    if (!parcel) {
      return NextResponse.json(await call17Track('deletetrack', [{ number: trackingNumber }]));
    }

    await removeParcel(parcel);
    return okResponse({ accepted: [{ number: trackingNumber, carrier: parcel.carrier }] });
  } catch (error) {
    return errorResponse(error, 'Failed to delete package');
  }
}
