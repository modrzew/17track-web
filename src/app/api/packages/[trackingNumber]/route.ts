import { NextRequest, NextResponse } from 'next/server';
import { changeParcelCarrier, removeParcel } from '@/lib/server/handover';
import { getParcel, listEvents, setTitle } from '@/lib/server/parcels';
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

    if (getParcel(trackingNumber) && request.nextUrl.searchParams.get('refresh') === '1') {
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

    if (tag === undefined) {
      return NextResponse.json(await changeParcelCarrier(trackingNumber, carrier));
    }

    if (!getParcel(trackingNumber)) {
      return NextResponse.json(
        await call17Track('changeinfo', [{ number: trackingNumber, carrier, items: { tag } }])
      );
    }
    setTitle(trackingNumber, tag);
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
