import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

process.env.DATABASE_PATH = ':memory:';
process.env.SEVENTEENTRACK_TOKEN = 'test-token';
process.env.SEVENTEENTRACK_API_URL = 'http://17track.test';
process.env.NTFY_URL = 'http://ntfy.test';
process.env.NTFY_TOPIC = 'parcels';
process.env.APP_URL = 'http://app.test';

import type { TrackListItem } from '@/lib/types';
import { getDb } from './db';
import { migrateSupportedParcels, moveFrom17Track, moveTo17Track, removeParcel } from './handover';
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
      const { page_no } = body as { page_no: number };
      return {
        code: 0,
        page: { page_total: Math.ceil(remote.length / 40) },
        data: { accepted: remote.slice((page_no - 1) * 40, page_no * 40) },
      };
    }
    case 'gettrackinfo': {
      assert.ok(parcels.length <= 40);
      const accepted = remote.filter(matches).map(({ number, carrier, tag }) => ({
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
      return { code: 0, data: { accepted, rejected: [] } };
    }
    case 'register': {
      const { number, carrier } = parcels[0];
      remote.push(remoteItem(number, { carrier }));
      return { code: 0, data: { accepted: [{ number, carrier }], rejected: [] } };
    }
  }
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
  changeCarrier('A', 99, 'other');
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
  await moveTo17Track(getParcel('A')!, UNSUPPORTED);
  assert.equal(getParcel('A'), null);
  assert.deepEqual(
    remote.map(item => item.carrier),
    [UNSUPPORTED]
  );

  remote[0].tag = 'Buty';
  await moveFrom17Track('A', SUPPORTED, 'test');
  assert.equal(getParcel('A')?.title, 'Buty');
  assert.equal(getParcel('A')?.on17Track, false);
  assert.equal(remote.length, 0);
});

test('moving to 17Track clears a leftover copy before registering', async () => {
  createParcel({ trackingNumber: 'A', carrier: SUPPORTED, provider: 'test', on17Track: true });
  remote = [remoteItem('A')];
  await moveTo17Track(getParcel('A')!, UNSUPPORTED);
  assert.deepEqual(calls, ['deletetrack', 'register']);
  assert.deepEqual(
    remote.map(item => item.carrier),
    [UNSUPPORTED]
  );
});
