import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, test } from 'node:test';

import { dhlPolandProvider } from './dhl-pl';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const NUMBER = '12345678901';
const request = {
  trackingNumber: NUMBER,
  carrier: 100226,
  params: {},
  createdAt: '2026-12-15T21:30:01.000Z',
};
const signal = new AbortController().signal;

const SOLUTION = 1234;
const challenge = {
  algorithm: 'SHA-256',
  challenge: createHash('sha256').update(`salt?expires=1&${SOLUTION}`).digest('hex'),
  salt: 'salt?expires=1&',
  signature: 'signature',
  maxnumber: 5000,
};

/** Answers like the portal and returns the bodies of the lookups it received */
function respondWith(body: unknown, { status = 200, challengeStatus = 200 } = {}) {
  const lookups: Array<Record<string, string>> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/auth/captcha/challenge')) {
      return Response.json(challenge, { status: challengeStatus });
    }
    assert.ok(url.endsWith('/shipment/status'));
    lookups.push(JSON.parse(init.body as string));
    return Response.json(body, { status });
  }) as typeof fetch;
  return lookups;
}

// As returned for a real parcel that DHL had just accepted
const shipment = {
  shipmentNumber: NUMBER,
  sender: 'EXAMPLE SENDER',
  dateOfPostingUtc: '2026-12-15T23:00:00Z',
  timelineStep: 'Sent',
  step: 'The shipment is on its way',
  title: '',
  description: 'Your package has been shipped and is on its way.',
  status: 'TT_DWP',
  internalStatus: 'DWP',
  planOfDeliveryFromUtc: null,
  planOfDeliveryToUtc: null,
  deliveryDateUtc: '2026-12-16T23:00:00Z',
  receiptDateUtc: null as string | null,
};

function track(overrides: Partial<typeof shipment> = {}) {
  respondWith([
    { number: NUMBER, numberType: 'Shipment', shipments: [{ ...shipment, ...overrides }] },
  ]);
  return dhlPolandProvider.track(request, signal);
}

test('solves the challenge and returns the current status without a time', async () => {
  const lookups = respondWith([{ number: NUMBER, shipments: [shipment] }]);
  assert.deepEqual(await dhlPolandProvider.track(request, signal), {
    status: 'InTransit',
    events: [{ time: undefined, description: 'The shipment is on its way' }],
  });

  assert.equal(lookups.length, 1);
  assert.equal(lookups[0].number1, NUMBER);
  const solution = JSON.parse(Buffer.from(lookups[0]['captcha-payload'], 'base64').toString());
  const { algorithm, challenge: hash, salt, signature } = challenge;
  assert.deepEqual(solution, { algorithm, challenge: hash, number: SOLUTION, salt, signature });
});

test('a delivery has the time of receipt', async () => {
  const result = await track({
    status: 'TT_DOR',
    timelineStep: 'Delivered',
    step: 'Parcel has been delivered',
    receiptDateUtc: '2026-12-17T09:15:00Z',
  });
  assert.deepEqual(result, {
    status: 'Delivered',
    events: [{ time: '2026-12-17T09:15:00Z', description: 'Parcel has been delivered' }],
  });
});

test('maps codes first, then the timeline step', async () => {
  const cases = [
    ['TT_EDWP', 'None', 'InTransit'],
    ['TT_MAG', 'Route', 'InTransit'],
    ['TT_LK', 'Delivery', 'InTransit'],
    ['TT_AWI', 'Delivery', 'PickUp'],
    ['TT_DELAY_KUR', 'Delivery', 'Alert'],
    ['TT_ZWN', 'ReturnToSender', 'Undelivered'],
    ['TT_DOR_ZWN', 'DeliveredToSender', 'Undelivered'],
    ['TT_NEW', 'Delivered', 'Delivered'],
    ['TT_NEW', 'Somewhere', 'InTransit'],
    // Checking stops once a parcel is delivered, so a pickup code alone must not be enough
    ['TT_OP', 'Delivery', 'InTransit'],
    ['TT_OP', 'Delivered', 'Delivered'],
  ];
  for (const [status, timelineStep, expected] of cases) {
    const result = await track({ status, timelineStep, step: 'Some text' });
    assert.equal(result?.status, expected, `${status} at ${timelineStep}`);
  }
});

test('a parcel waiting at a pickup point is recognised by its wording', async () => {
  const waiting = { status: 'TT_LK', step: 'Przesyłka czeka na odbiór' };
  assert.equal((await track({ ...waiting, timelineStep: 'Delivery' }))?.status, 'PickUp');
  // Here it's the sender who waits for a courier
  assert.equal((await track({ ...waiting, timelineStep: 'None' }))?.status, 'InTransit');
});

test('the description falls back to the title, then to the code', async () => {
  const titled = await track({ step: '', title: 'Out with the courier' });
  assert.equal(titled?.events[0].description, 'Out with the courier');
  const bare = await track({ step: '', title: '' });
  assert.equal(bare?.events[0].description, 'TT_DWP');
});

test('an unknown number is not found, not an error', async () => {
  respondWith([{ number: NUMBER, shipments: [] }]);
  assert.equal(await dhlPolandProvider.track(request, signal), null);
});

test('anything unexpected is thrown so the check is retried', async () => {
  const check = () => dhlPolandProvider.track(request, signal);

  respondWith([], { challengeStatus: 503 });
  await assert.rejects(check(), /HTTP 503/);
  respondWith({ errors: {} }, { status: 422 });
  await assert.rejects(check(), /HTTP 422/);
  respondWith({});
  await assert.rejects(check(), /no shipments/);
  respondWith([{ number: NUMBER, shipments: [{ ...shipment, shipmentNumber: '10987654321' }] }]);
  await assert.rejects(check(), /different shipment/);
  respondWith([{ number: NUMBER, shipments: [{ shipmentNumber: NUMBER }] }]);
  await assert.rejects(check(), /no status/);
});

test('only takes 11-digit waybills', () => {
  const supports = (trackingNumber: string) =>
    dhlPolandProvider.supports?.({ trackingNumber, carrier: 100226, params: {} });
  assert.equal(supports(NUMBER), true);
  assert.equal(supports('1234567890'), false);
  assert.equal(supports('JJD000000000000000001'), false);
});
