import type { PackageStatusName } from '@/lib/status';
import { getCarrierName } from './carrierNames';
import { getDb } from './db';
import type { Parcel, ParcelEvent } from './parcels';
import { singleton } from './singleton';

const SEND_TIMEOUT_MS = 10_000;
const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;

const STATUS_LABELS: Record<PackageStatusName, string> = {
  NotFound: 'Not found',
  InTransit: 'In transit',
  PickUp: 'Ready for pickup',
  Undelivered: 'Delivery failed',
  Delivered: 'Delivered',
  Alert: 'Problem with the parcel',
  Expired: 'No updates for 30 days',
};

// Emoji shortcodes, see https://docs.ntfy.sh/emojis/
const STATUS_TAGS: Record<PackageStatusName, string> = {
  NotFound: 'question',
  InTransit: 'truck',
  PickUp: 'mailbox',
  Undelivered: 'warning',
  Delivered: 'white_check_mark',
  Alert: 'warning',
  Expired: 'hourglass',
};

interface NotificationRow {
  id: number;
  tracking_number: string;
  title: string;
  message: string;
  tag: string;
  created_at: string;
}

/** Call inside the transaction that stores the update, so neither can exist without the other. */
export function queueNotification(
  parcel: Parcel,
  status: PackageStatusName,
  newEvents: ParcelEvent[]
): void {
  if (!process.env.NTFY_TOPIC) return;

  const lines = [...newEvents]
    .reverse()
    .map(event => [event.description, event.location].filter(Boolean).join(', '));
  if (status === 'Expired') lines.push('This parcel is no longer checked.');
  const name = parcel.title || `${getCarrierName(parcel.carrier)} ${parcel.trackingNumber}`;

  getDb()
    .prepare(
      `INSERT INTO notifications (tracking_number, title, message, tag, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      parcel.trackingNumber,
      `${name}: ${STATUS_LABELS[status]}`,
      lines.join('\n') || 'The status has changed.',
      STATUS_TAGS[status],
      new Date().toISOString()
    );
}

async function send(notification: NotificationRow): Promise<void> {
  const { NTFY_URL, NTFY_TOPIC, NTFY_TOKEN, APP_URL } = process.env;

  // Published as JSON because titles in HTTP headers can't hold non-ASCII text
  const response = await fetch(NTFY_URL || 'https://ntfy.sh', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(NTFY_TOKEN ? { Authorization: `Bearer ${NTFY_TOKEN}` } : {}),
    },
    body: JSON.stringify({
      topic: NTFY_TOPIC,
      title: notification.title,
      message: notification.message,
      tags: [notification.tag],
      ...(APP_URL
        ? { click: new URL(encodeURIComponent(notification.tracking_number), APP_URL).href }
        : {}),
    }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`ntfy responded with HTTP ${response.status}`);
}

async function sendPending(): Promise<void> {
  const db = getDb();
  const expired = db
    .prepare('DELETE FROM notifications WHERE created_at < ?')
    .run(new Date(Date.now() - GIVE_UP_AFTER_MS).toISOString());
  if (expired.changes > 0) {
    console.error(`Dropped ${expired.changes} notification(s) that could not be sent for 24 hours`);
  }
  if (!process.env.NTFY_TOPIC) return;

  // One at a time, so that this also picks up what is queued while sending
  const next = db.prepare('SELECT * FROM notifications WHERE id > ? ORDER BY id LIMIT 1');
  let lastId = 0;
  while (true) {
    const notification = next.get(lastId) as NotificationRow | undefined;
    if (!notification) return;
    lastId = notification.id;

    try {
      await send(notification);
      db.prepare('DELETE FROM notifications WHERE id = ?').run(notification.id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : error;
      console.error(
        `Notifying about ${notification.tracking_number} failed, will retry: ${reason}`
      );
    }
  }
}

/** Sends everything in the outbox. Whatever fails stays there for the scheduler to retry. */
export async function flushNotifications(): Promise<void> {
  const state = singleton<{ running: Promise<void> | null }>('notifications', () => ({
    running: null,
  }));
  state.running ??= sendPending().finally(() => {
    state.running = null;
  });
  return state.running;
}
