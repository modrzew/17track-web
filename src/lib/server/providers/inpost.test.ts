import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { inpostProvider } from './inpost';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function respondWith(status: number, body: unknown) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
}

const request = {
  trackingNumber: '520113014363300121451535',
  carrier: 100043,
  params: {},
  createdAt: '2026-12-15T21:30:01.000Z',
};
const signal = new AbortController().signal;

test('maps a ShipX response to a status and newest-first events', async () => {
  respondWith(200, {
    tracking_number: request.trackingNumber,
    status: 'sent_from_source_branch',
    tracking_details: [
      {
        origin_status: 'WZO',
        status: 'sent_from_source_branch',
        agency: null,
        location: null,
        datetime: '2026-12-16T02:35:54.000+01:00',
      },
      {
        origin_status: 'POS',
        status: 'adopted_at_sorting_center',
        agency: null,
        location: null,
        datetime: '2026-12-16T00:38:02.000+01:00',
      },
      {
        origin_status: 'PPN',
        status: 'confirmed',
        agency: null,
        location: null,
        datetime: '2026-12-15T21:29:02.000+01:00',
      },
    ],
  });

  const result = await inpostProvider.track(request, signal);
  assert.equal(result?.status, 'InTransit');
  assert.deepEqual(
    result?.events.map(event => event.description),
    ['In transit', 'Adopted at sorting centre', 'Prepared by sender']
  );
  // Offsets are converted to UTC and the newest event comes first
  assert.deepEqual(
    result?.events.map(event => event.time),
    ['2026-12-16T01:35:54.000Z', '2026-12-15T23:38:02.000Z', '2026-12-15T20:29:02.000Z']
  );
});

test('a delivered parcel stops as Delivered', async () => {
  respondWith(200, {
    status: 'delivered',
    tracking_details: [
      { status: 'delivered', datetime: '2026-12-18T11:20:06.000+01:00' },
      { status: 'ready_to_pickup', datetime: '2026-12-18T10:14:01.000+01:00' },
    ],
  });

  const result = await inpostProvider.track(request, signal);
  assert.equal(result?.status, 'Delivered');
  assert.equal(result?.events[0].description, 'Delivered');
});

test('pickup states become PickUp', async () => {
  respondWith(200, {
    status: 'ready_to_pickup',
    tracking_details: [{ status: 'ready_to_pickup', datetime: '2026-12-18T10:14:01.000Z' }],
  });

  const result = await inpostProvider.track(request, signal);
  assert.equal(result?.status, 'PickUp');
});

test('an unknown number is not found, not an error', async () => {
  respondWith(404, {
    trackingNumber: request.trackingNumber,
    message: 'Tracking information not found.',
  });

  assert.equal(await inpostProvider.track(request, signal), null);
});

test('a server error is thrown so the check is retried', async () => {
  respondWith(503, {});
  await assert.rejects(inpostProvider.track(request, signal), /HTTP 503/);
});

test('a status we do not know yet stays InTransit with the raw code', async () => {
  respondWith(200, {
    status: 'brand_new_status',
    tracking_details: [{ status: 'brand_new_status', datetime: '2026-12-16T02:35:54.000Z' }],
  });

  const result = await inpostProvider.track(request, signal);
  assert.equal(result?.status, 'InTransit');
  assert.equal(result?.events[0].description, 'brand_new_status');
});

test('location falls back from location to agency', async () => {
  respondWith(200, {
    status: 'out_for_delivery',
    tracking_details: [
      { status: 'out_for_delivery', location: 'Warszawa', datetime: '2026-12-16T02:35:54.000Z' },
      { status: 'confirmed', agency: 'Kraków', datetime: '2026-12-15T21:29:02.000Z' },
      { status: 'created', datetime: '2026-12-15T21:00:00.000Z' },
    ],
  });

  const result = await inpostProvider.track(request, signal);
  assert.deepEqual(
    result?.events.map(event => event.location),
    ['Warszawa', 'Kraków', undefined]
  );
});

test('an event without a usable time fails the check', async () => {
  respondWith(200, {
    status: 'confirmed',
    tracking_details: [{ status: 'confirmed', datetime: 'not a date' }],
  });

  await assert.rejects(inpostProvider.track(request, signal), /invalid time/i);
});
