import type { PackageStatusName } from '@/lib/status';
import type { ProviderEvent, TrackingProvider } from './types';

/**
 * InPost (Poland) tracking through the public ShipX PL API.
 *
 * The endpoint needs no authentication and answers with the full history, newest event first.
 * It only knows a number for about 45 days after the parcel was created, and returns 404 for
 * anything it has never seen, which we treat as "not found yet".
 *
 * The official InPost "Global Tracking" API (developers.inpost-group.com) was rejected: it needs
 * OAuth 2.1 client credentials issued to contracted merchants and reports events "according to the
 * authenticated merchant", so it does not fit tracking arbitrary parcels.
 */

const TRACKING_URL = 'https://api-shipx-pl.easypack24.net/v1/tracking';

interface ShipXEvent {
  status?: unknown;
  origin_status?: unknown;
  agency?: unknown;
  location?: unknown;
  datetime?: unknown;
}

interface ShipXResponse {
  status?: unknown;
  tracking_details?: unknown;
}

/** ShipX PL status name -> app status and a stable, human-readable description. */
const STATUSES: Record<string, { status: PackageStatusName; description: string }> = {
  // Creation and first mile
  created: { status: 'InTransit', description: 'Parcel created' },
  confirmed: { status: 'InTransit', description: 'Prepared by sender' },
  taken_by_courier: { status: 'InTransit', description: 'Collected by courier' },
  taken_by_courier_from_pok: { status: 'InTransit', description: 'Collected by courier' },
  collected_from_sender: { status: 'InTransit', description: 'Collected from sender' },
  dispatched_by_sender: { status: 'InTransit', description: 'Dispatched at Paczkomat' },
  dispatched_by_sender_to_pok: { status: 'InTransit', description: 'Dispatched at PaczkoPunkt' },

  // Mid-mile
  accepted_from_courier_by_warehouse: {
    status: 'InTransit',
    description: 'Adopted at logistics centre',
  },
  adopted_at_sorting_center: { status: 'InTransit', description: 'Adopted at sorting centre' },
  adopted_at_source_branch: { status: 'InTransit', description: 'Adopted at InPost branch' },
  adopted_at_target_branch: { status: 'InTransit', description: 'Adopted at target branch' },
  sent_from_source_branch: { status: 'InTransit', description: 'In transit' },
  sent_from_sorting_center: { status: 'InTransit', description: 'Sent from sorting centre' },
  sent_to_client_hub: { status: 'InTransit', description: 'Handed over to partner carrier' },
  'sent_to_client_hub-fix': { status: 'InTransit', description: 'Handed over to partner carrier' },

  // Last mile
  out_for_delivery: { status: 'InTransit', description: 'Handed for delivery' },
  out_for_delivery_to_address: { status: 'InTransit', description: 'Out for delivery' },
  pickup_reminder_sent_address: { status: 'InTransit', description: 'Out for delivery' },
  readdressed: { status: 'InTransit', description: 'Delivery readdressed' },
  redirect_to_box: { status: 'InTransit', description: 'Redirected to Paczkomat' },
  canceled_redirect_to_box: { status: 'InTransit', description: 'Redirect cancelled' },
  unstack_from_box_machine: {
    status: 'InTransit',
    description: 'On the way to the original Paczkomat',
  },
  unstack_from_customer_service_point: {
    status: 'InTransit',
    description: 'On the way to the chosen Paczkomat',
  },
  oversized: { status: 'InTransit', description: 'Marked as oversized' },
  offer_selected: { status: 'InTransit', description: 'Offer selected' },
  offers_prepared: { status: 'InTransit', description: 'Offers prepared' },
  other: { status: 'InTransit', description: 'Other status' },
  return_pickup_confirmation_to_sender: {
    status: 'InTransit',
    description: 'Return documents prepared',
  },

  // Waiting for the recipient
  ready_to_pickup: { status: 'PickUp', description: 'Ready for pickup at Paczkomat' },
  ready_to_pickup_from_branch: { status: 'PickUp', description: 'Waiting at InPost branch' },
  ready_to_pickup_from_pok: { status: 'PickUp', description: 'Waiting at PaczkoPunkt' },
  ready_to_pickup_from_pok_registered: {
    status: 'PickUp',
    description: 'Waiting at PaczkoPunkt',
  },
  courier_avizo_in_customer_service_point: {
    status: 'PickUp',
    description: 'Waiting for pickup at PaczkoPunkt',
  },
  stack_in_box_machine: { status: 'PickUp', description: 'Stored in a temporary Paczkomat' },
  stack_in_customer_service_point: { status: 'PickUp', description: 'Stored at PaczkoPunkt' },
  pickup_reminder_sent: { status: 'PickUp', description: 'Pickup reminder sent' },

  // Done
  delivered: { status: 'Delivered', description: 'Delivered' },

  // Something went wrong, but the parcel may still move
  claimed: { status: 'Alert', description: 'Parcel under claim process' },
  delay_in_delivery: { status: 'Alert', description: 'Possible delivery delay' },
  missing: { status: 'Alert', description: 'Parcel missing' },
  canceled: { status: 'Alert', description: 'Label cancelled' },

  // Not delivered, usually on the way back to the sender
  avizo: { status: 'Undelivered', description: 'Uncollected, returning to sender' },
  taken_by_courier_from_customer_service_point: {
    status: 'Undelivered',
    description: 'Returned to sender',
  },
  rejected_by_receiver: { status: 'Undelivered', description: 'Rejected by recipient' },
  returned_to_sender: { status: 'Undelivered', description: 'Returned to sender' },
  pickup_time_expired: { status: 'Undelivered', description: 'Pickup time expired' },
  stack_parcel_pickup_time_expired: { status: 'Undelivered', description: 'Pickup time expired' },
  stack_parcel_in_box_machine_pickup_time_expired: {
    status: 'Undelivered',
    description: 'Pickup time expired',
  },
  undelivered: { status: 'Undelivered', description: 'Undeliverable' },
  undelivered_cod_cash_receiver: {
    status: 'Undelivered',
    description: 'Undeliverable: COD conditions not met',
  },
  undelivered_incomplete_address: {
    status: 'Undelivered',
    description: 'Undeliverable: incorrect delivery details',
  },
  undelivered_lack_of_access_letterbox: {
    status: 'Undelivered',
    description: 'Undeliverable: no mailbox',
  },
  undelivered_no_mailbox: { status: 'Undelivered', description: 'Undeliverable: no mailbox' },
  undelivered_unknown_receiver: {
    status: 'Undelivered',
    description: 'Undeliverable: receiver unknown',
  },
  undelivered_wrong_address: {
    status: 'Undelivered',
    description: 'Undeliverable: incorrect delivery details',
  },
  undelivered_not_live_address: {
    status: 'Undelivered',
    description: 'Undeliverable: incorrect delivery details',
  },
};

function mapStatus(status: string): { status: PackageStatusName; description: string } {
  // A status we do not know yet is still progress, and the raw code keeps events stable
  return STATUSES[status] ?? { status: 'InTransit', description: status };
}

function toEvent(detail: ShipXEvent): ProviderEvent & { time: string } {
  const status = typeof detail.status === 'string' ? detail.status : undefined;
  if (!status) throw new Error(`InPost event without a status: ${JSON.stringify(detail)}`);

  const time = new Date(detail.datetime as string);
  if (isNaN(time.getTime())) {
    throw new Error(`InPost event "${status}" has an invalid time: ${String(detail.datetime)}`);
  }

  const location = [detail.location, detail.agency].find(
    value => typeof value === 'string' && value.trim() !== ''
  ) as string | undefined;

  const { description } = mapStatus(status);
  return { time: time.toISOString(), description, location: location?.trim() };
}

export const inpostProvider: TrackingProvider = {
  id: 'inpost',
  carriers: [100043], // InPost (PL)

  async track({ trackingNumber }, signal) {
    const response = await fetch(`${TRACKING_URL}/${encodeURIComponent(trackingNumber)}`, {
      signal,
    });
    // The carrier does not know the number, which is normal for a brand-new parcel
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = (await response.json()) as ShipXResponse;
    const details = Array.isArray(data.tracking_details)
      ? (data.tracking_details as ShipXEvent[])
      : [];

    const current = typeof data.status === 'string' ? data.status : details[0]?.status;
    if (typeof current !== 'string') throw new Error('InPost response has no status');

    return {
      status: mapStatus(current).status,
      // The API already returns newest first; sorting keeps that guarantee even if it changes
      events: details.map(toEvent).sort((a, b) => b.time.localeCompare(a.time)),
    };
  },
};
