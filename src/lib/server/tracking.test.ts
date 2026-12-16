import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';
process.env.SEVENTEENTRACK_TOKEN = 'test-token';
process.env.SEVENTEENTRACK_API_URL = 'http://17track.test';
process.env.NTFY_URL = 'http://ntfy.test';
process.env.NTFY_TOPIC = 'parcels';
process.env.APP_URL = 'http://app.test';

import { NextRequest } from 'next/server';
import { DELETE, PATCH } from '@/app/api/packages/[trackingNumber]/route';
import { POST } from '@/app/api/packages/route';
import type { TrackListItem } from '@/lib/types';
import { getDb } from './db';
import { migrateSupportedParcels, removeParcel } from './handover';
import { flushNotifications } from './notifications';
import { changeCarrier, createParcel, getParcel, listEvents, listDueParcels } from './parcels';
import { providers } from './providers';
import type { TrackingResult } from './providers/types';
import { checkDueParcels } from './scheduler';
import { checkParcel } from './tracker';

const SUPPORTED = 1;
const UNSUPPORTED = 2;
const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

// The carrier, 17Track and ntfy, as the code under test sees them
let track: () => Promise<TrackingResult | null>;
let remote: TrackListItem[];
let remoteEvents: Record<string, Array<{ time_utc: string; description: string }>>;
let deletesFail: boolean;
let pagingIgnored: boolean;
let ntfyStatus: number;
let sent: Array<Record<string, unknown>>;
let calls: string[];

providers.push({ id: 'test', carriers: [SUPPORTED], track: () => track() });

function remoteItem(number: string, overrides: Partial<TrackListItem> = {}): TrackListItem {
  return {
    number,
    carrier: SUPPORTED,
    package_status: 'InTransit',
    latest_event_time: ago(5 * HOUR),
    latest_event_info: 'Seen by 17Track',
    register_time: ago(48 * HOUR),
    track_time: ago(HOUR),
    ...overrides,
  };
}

function respondAs17Track(endpoint: string, body: never): unknown {
  const parcels = body as Array<{ number: string; carrier?: number; carrier_new?: number }>;
  const matches = (item: TrackListItem) =>
    parcels.some(p => p.number === item.number && (!p.carrier || p.carrier === item.carrier));

  switch (endpoint) {
    case 'gettracklist': {
      const { page_no = 1, number } = body as { page_no?: number; number?: string };
      const found = remote.filter(item => !number || item.number === number);
      const start = pagingIgnored ? 0 : (page_no - 1) * 40;
      return {
        code: 0,
        page: { page_total: Math.ceil(found.length / 40) },
        data: { accepted: found.slice(start, start + 40) },
      };
    }
    case 'gettrackinfo': {
      assert.ok(parcels.length <= 40);
      // Like the real one, this leaves out parcels without any tracking info
      const known = remote.filter(item => matches(item) && item.latest_event_info);
      const accepted = known.map(({ number, carrier, tag }) => ({
        number,
        carrier,
        tag,
        track_info: { tracking: { providers: [{ events: remoteEvents[number] ?? [] }] } },
      }));
      return { code: 0, data: { accepted, rejected: [] } };
    }
    case 'deletetrack': {
      assert.ok(parcels.length <= 40);
      if (deletesFail) return { code: -1, msg: 'down', data: {} };
      const accepted = remote.filter(matches);
      remote = remote.filter(item => !matches(item));
      const rejected = parcels
        .filter(({ number }) => !accepted.some(item => item.number === number))
        .map(({ number }) => ({ number, error: { code: -18019902, message: 'Not registered' } }));
      return { code: 0, data: { accepted, rejected } };
    }
    case 'register': {
      const { number, carrier } = parcels[0];
      remote.push(remoteItem(number, parcels[0]));
      return { code: 0, data: { accepted: [{ number, carrier }], rejected: [] } };
    }
  }
  if (endpoint === 'changecarrier') return { code: 0, data: { accepted: parcels, rejected: [] } };
  throw new Error(`Unexpected 17Track call: ${endpoint}`);
}

globalThis.fetch = (async (url: string, init: RequestInit) => {
  const body = JSON.parse(init.body as string);
  if (url.startsWith('http://ntfy.test')) {
    if (ntfyStatus === 200) sent.push(body);
    return new Response('{}', { status: ntfyStatus });
  }
  const endpoint = url.split('/').pop()!;
  calls.push(endpoint);
  return Response.json(respondAs17Track(endpoint, body as never));
}) as typeof fetch;

beforeEach(async () => {
  await flushNotifications();
  getDb().exec('DELETE FROM parcels; DELETE FROM notifications;');
  track = async () => null;
  remote = [];
  remoteEvents = {};
  deletesFail = false;
  pagingIgnored = false;
  ntfyStatus = 200;
  sent = [];
  calls = [];
});

const addParcel = (trackingNumber: string, createdAt?: string) =>
  createParcel({ trackingNumber, carrier: SUPPORTED, provider: 'test', title: 'Buty', createdAt });

async function check(trackingNumber: string) {
  await checkParcel(trackingNumber);
  await flushNotifications();
}

test('the first check fills in history silently, later updates notify once', async () => {
  addParcel('A');
  const created = { time: ago(3 * HOUR), description: 'Created' };
  const arrived = { time: ago(HOUR), description: 'Dotarła', location: 'Łódź' };

  track = async () => ({ status: 'InTransit', events: [created] });
  await check('A');
  assert.equal(listEvents('A').length, 1);
  assert.deepEqual(sent, []);

  track = async () => ({ status: 'PickUp', events: [arrived, created] });
  await check('A');
  await check('A');
  assert.deepEqual(
    listEvents('A').map(event => event.description),
    ['Dotarła', 'Created']
  );
  assert.deepEqual(sent, [
    {
      topic: 'parcels',
      title: 'Buty: Ready for pickup',
      message: 'Dotarła, Łódź',
      tags: ['mailbox'],
      click: 'http://app.test/A',
    },
  ]);
});

test('an event without a time is stored once, when it is first seen', async () => {
  createParcel({
    trackingNumber: 'A',
    carrier: SUPPORTED,
    provider: 'test',
    importedEvents: [{ occurredAt: ago(2 * HOUR), description: 'Imported', location: '' }],
  });
  const report = (description: string) => {
    track = async () => ({ status: 'InTransit', events: [{ description }] });
  };
  const descriptions = () => listEvents('A').map(event => event.description);

  report('On its way');
  await check('A');
  const [first] = listEvents('A');
  assert.ok(Date.now() - new Date(first.occurredAt).getTime() < 5000);
  await check('A');
  assert.deepEqual(descriptions(), ['On its way', 'Imported']);
  assert.deepEqual(sent, []);

  report('With courier');
  await check('A');
  await check('A');
  assert.deepEqual(descriptions(), ['With courier', 'On its way', 'Imported']);
  assert.equal(sent.length, 1);

  // Going back to an earlier state is news again
  await new Promise(resolve => setTimeout(resolve, 2)); // Never in the same millisecond
  report('On its way');
  await check('A');
  assert.deepEqual(descriptions(), ['On its way', 'With courier', 'On its way', 'Imported']);
  assert.equal(sent.length, 2);
});

test('a notification ntfy refuses is sent later', async () => {
  addParcel('A');
  await check('A');
  ntfyStatus = 500;
  track = async () => ({ status: 'InTransit', events: [{ time: ago(HOUR), description: 'x' }] });
  await check('A');
  assert.equal(sent.length, 0);

  ntfyStatus = 200;
  await flushNotifications();
  assert.equal(sent.length, 1);
});

test('a notification queued while another is being sent goes out right after it', async () => {
  for (const number of ['A', 'B']) {
    addParcel(number);
    await check(number);
  }
  track = async () => ({ status: 'InTransit', events: [{ time: ago(HOUR), description: 'x' }] });
  await checkParcel('A'); // Starts sending
  await checkParcel('B'); // Queues another meanwhile
  await flushNotifications();
  assert.equal(sent.length, 2);
});

test('a parcel due just after a scheduler tick is checked in that tick', async () => {
  addParcel('A');
  let checks = 0;
  track = async () => (checks++, null);
  const due = getDb().prepare('UPDATE parcels SET next_check_at = ?');

  due.run(new Date(Date.now() + 100).toISOString());
  await checkDueParcels();
  assert.equal(checks, 1);

  due.run(new Date(Date.now() + 60_000).toISOString());
  await checkDueParcels();
  assert.equal(checks, 1);
});

test('delivered and long-silent parcels are no longer checked', async () => {
  addParcel('DELIVERED');
  track = async () => ({ status: 'Delivered', events: [{ time: ago(0), description: 'x' }] });
  await check('DELIVERED');
  assert.equal(getParcel('DELIVERED')?.nextCheckAt, null);

  addParcel('SILENT', ago(31 * 24 * HOUR));
  track = async () => null;
  await check('SILENT');
  assert.equal(getParcel('SILENT')?.status, 'Expired');
  assert.equal(getParcel('SILENT')?.nextCheckAt, null);
});

test('failures keep the known state and back off', async () => {
  addParcel('A');
  track = async () => ({ status: 'PickUp', events: [{ time: ago(HOUR), description: 'x' }] });
  await check('A');

  const delays: number[] = [];
  track = async () => {
    throw new Error('HTTP 503');
  };
  for (let i = 0; i < 7; i++) {
    await check('A');
    const next = new Date(getParcel('A')!.nextCheckAt!).getTime();
    delays.push(Math.round((next - Date.now()) / 60_000));
  }
  assert.deepEqual(delays, [15, 30, 60, 120, 240, 360, 360]);
  assert.equal(getParcel('A')?.status, 'PickUp');
  assert.equal(getParcel('A')?.lastError, 'HTTP 503');

  // The carrier forgetting the number doesn't undo what we know either
  track = async () => null;
  await check('A');
  assert.equal(getParcel('A')?.status, 'PickUp');
  assert.equal(getParcel('A')?.lastError, null);
});

test('a provider returning an invalid time is a failed check, not a corrupt event', async () => {
  addParcel('A');
  track = async () => ({ status: 'InTransit', events: [{ time: 'yesterday', description: 'x' }] });
  await check('A');
  assert.match(getParcel('A')!.lastError!, /Invalid event time/);
  assert.equal(listEvents('A').length, 0);
});

test('a result that arrives after the parcel was deleted or moved is discarded', async () => {
  addParcel('A');
  let finish!: (result: TrackingResult) => void;
  track = () => new Promise(resolve => (finish = resolve));
  const running = checkParcel('A');
  changeCarrier('A', 99, 'other', {});
  finish({ status: 'Delivered', events: [{ time: ago(0), description: 'Old carrier' }] });
  await running;
  assert.equal(getParcel('A')?.status, 'NotFound');
  assert.equal(listEvents('A').length, 0);
});

test('sync moves supported parcels with their title, fields and history', async () => {
  remote = [
    remoteItem('MOVE', { tag: 'Lamp', destination_postal_code: '00-001' }),
    remoteItem('STAY', { carrier: UNSUPPORTED }),
  ];
  remoteEvents.MOVE = [
    { time_utc: ago(5 * HOUR), description: '17Track: sorted' },
    { time_utc: ago(40 * HOUR), description: '17Track: origin' },
  ];
  // The carrier only knows the recent part, worded differently
  track = async () => ({
    status: 'InTransit',
    events: [{ time: ago(6 * HOUR), description: 'Carrier: sorted' }],
  });

  assert.deepEqual(await migrateSupportedParcels(), ['MOVE']);
  assert.deepEqual(
    remote.map(item => item.number),
    ['STAY']
  );
  const parcel = getParcel('MOVE')!;
  assert.equal(parcel.title, 'Lamp');
  assert.deepEqual(parcel.params, { postal_code: '00-001' });
  assert.equal(parcel.on17Track, false);
  assert.deepEqual(
    listEvents('MOVE').map(event => event.description),
    ['Carrier: sorted', '17Track: origin']
  );
  assert.equal(getParcel('STAY'), null);
  assert.deepEqual(await migrateSupportedParcels(), []);
});

test('sync handles several pages and checks only undelivered parcels, one at a time', async () => {
  remote = Array.from({ length: 95 }, (_, i) =>
    remoteItem(`P${i}`, { package_status: i < 3 ? 'InTransit' : 'Delivered' })
  );
  let checks = 0;
  let active = 0;
  let peak = 0;
  track = async () => {
    checks++;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return null;
  };
  assert.equal((await migrateSupportedParcels()).length, 95);
  assert.equal(checks, 3);
  assert.equal(peak, 1);
  assert.equal(remote.length, 0);
  assert.equal(listDueParcels(new Date().toISOString()).length, 0);
  assert.equal(listEvents('P94')[0].description, 'Seen by 17Track');
});

test('if 17Track fails to delete, the parcel is safe here and the next sync cleans up', async () => {
  remote = [remoteItem('A')];
  deletesFail = true;
  await assert.rejects(migrateSupportedParcels());
  assert.equal(getParcel('A')?.on17Track, true);
  await assert.rejects(removeParcel(getParcel('A')!));
  assert.ok(getParcel('A'));

  deletesFail = false;
  assert.deepEqual(await migrateSupportedParcels(), []);
  assert.equal(remote.length, 0);
  assert.equal(getParcel('A')?.on17Track, false);
});

test('changing the carrier moves a parcel to 17Track and back', async () => {
  addParcel('A');
  await patchCarrier('A', UNSUPPORTED);
  assert.equal(getParcel('A'), null);
  assert.deepEqual(
    remote.map(item => item.carrier),
    [UNSUPPORTED]
  );

  remote[0].tag = 'Buty';
  await patchCarrier('A', SUPPORTED);
  assert.equal(getParcel('A')?.title, 'Buty');
  assert.equal(getParcel('A')?.on17Track, false);
  assert.equal(remote.length, 0);
});

test('moving to 17Track clears a leftover copy before registering', async () => {
  createParcel({ trackingNumber: 'A', carrier: SUPPORTED, provider: 'test', on17Track: true });
  remote = [remoteItem('A')];
  await patchCarrier('A', UNSUPPORTED);
  assert.deepEqual(calls, ['deletetrack', 'register']);
  assert.deepEqual(
    remote.map(item => item.carrier),
    [UNSUPPORTED]
  );
});

const BASE = 'http://app.test/api/packages';
const request = (method: string, url: string, body?: unknown) =>
  new NextRequest(url, { method, body: body ? JSON.stringify(body) : undefined });
const context = (trackingNumber: string) => ({ params: Promise.resolve({ trackingNumber }) });
const patchCarrier = (number: string, carrier: number) =>
  PATCH(request('PATCH', `${BASE}/${number}`, { carrier }), context(number));

test('a parcel added while 17Track still has it does not return after being deleted', async () => {
  remote = [remoteItem('A')];
  await POST(request('POST', BASE, { number: 'A', carrier: SUPPORTED }));
  assert.equal(remote.length, 0);
  assert.equal(getParcel('A')?.on17Track, false);

  // The same, but 17Track is down at the time
  remote = [remoteItem('B')];
  deletesFail = true;
  await POST(request('POST', BASE, { number: 'B', carrier: SUPPORTED }));
  assert.equal(getParcel('B')?.on17Track, true);
  deletesFail = false;
  await DELETE(request('DELETE', `${BASE}/B`), context('B'));
  assert.deepEqual(await migrateSupportedParcels(), []);
  assert.equal(getParcel('B'), null);
});

test('own parcels can be added and deleted while 17Track is down or not set up', async () => {
  await POST(request('POST', BASE, { number: 'A', carrier: SUPPORTED }));
  deletesFail = true;
  assert.equal((await DELETE(request('DELETE', `${BASE}/A`), context('A'))).status, 200);
  assert.equal(getParcel('A'), null);

  const token = process.env.SEVENTEENTRACK_TOKEN;
  delete process.env.SEVENTEENTRACK_TOKEN;
  try {
    calls = [];
    await POST(request('POST', BASE, { number: 'B', carrier: SUPPORTED }));
    assert.equal((await DELETE(request('DELETE', `${BASE}/B`), context('B'))).status, 200);
    assert.deepEqual(calls, []);
  } finally {
    process.env.SEVENTEENTRACK_TOKEN = token;
  }
});

test('changing the carrier keeps the title and the fields that describe the parcel', async () => {
  // Nothing found yet, which is the usual reason to correct the carrier
  remote = [
    remoteItem('A', {
      carrier: UNSUPPORTED,
      tag: 'Lamp',
      latest_event_info: '',
      destination_postal_code: '00-001',
      phone_number_last_4: '1234',
      special_tracking_info: { number_type: '2' }, // Only means something to the old carrier
    }),
  ];
  await patchCarrier('A', SUPPORTED);
  assert.equal(getParcel('A')?.title, 'Lamp');
  assert.deepEqual(getParcel('A')?.params, { postal_code: '00-001', phone_number_last_4: '1234' });

  await patchCarrier('A', UNSUPPORTED);
  assert.equal(getParcel('A'), null);
  assert.equal(remote[0].tag, 'Lamp');
  assert.equal(remote[0].destination_postal_code, '00-001');
  assert.equal(remote[0].phone_number_last_4, '1234');
});

test('supports() sees the fields of a parcel whose carrier is changed', async () => {
  const provider = providers.find(p => p.id === 'test')!;
  provider.supports = ({ params }) => Boolean(params.postal_code);
  try {
    remote = [
      remoteItem('WITH', { carrier: UNSUPPORTED, destination_postal_code: '00-001' }),
      remoteItem('WITHOUT', { carrier: UNSUPPORTED }),
    ];
    await patchCarrier('WITH', SUPPORTED);
    await patchCarrier('WITHOUT', SUPPORTED);
    assert.ok(getParcel('WITH'));
    assert.equal(getParcel('WITHOUT'), null);
  } finally {
    delete provider.supports;
  }
});

test('if 17Track ignored page_no, sync would still end and say what it missed', async () => {
  remote = Array.from({ length: 95 }, (_, i) => remoteItem(`P${i}`, { carrier: UNSUPPORTED }));
  pagingIgnored = true;
  const warnings: string[] = [];
  const { warn } = console;
  console.warn = (message: string) => warnings.push(message);
  try {
    assert.deepEqual(await migrateSupportedParcels(), []);
  } finally {
    console.warn = warn;
  }
  assert.match(warnings[0], /page 2 of 3/);
});
