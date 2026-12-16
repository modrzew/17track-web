import { createHash } from 'node:crypto';
import type { PackageStatusName } from '@/lib/status';
import type { TrackingProvider } from './types';

/**
 * DHL eCommerce Poland (formerly DHL Parcel Polska) tracking through the guest API behind
 * mojdhl.pl, DHL's own customer portal.
 *
 * It needs no account, only a small proof of work per request. It knows a parcel's current status
 * but neither its history nor since when the status applies. Only the delivery itself has a time.
 *
 * Rejected alternatives: the official APIs (api.dhlecommerce.dhl.com and DHL24 WebAPI2) need a
 * merchant's credentials, and the page with the full history (sprawdz.dhl.com.pl) needs a reCAPTCHA.
 */

const API_URL = 'https://mojdhl.pl/api/dhl/public';
// The API words its statuses in the requested language: English or Polish
const HEADERS = { accept: 'application/json', 'accept-language': 'en' };
// The API asks for up to 100,000 attempts, which take about 0.1 s
const MAX_ATTEMPTS = 1_000_000;

interface Challenge {
  algorithm: string;
  challenge: string;
  salt: string;
  signature: string;
  maxnumber: number;
}

interface Shipment {
  shipmentNumber?: unknown;
  /** Fine-grained code, see CODES */
  status?: unknown;
  /** Position on the portal's timeline, see TIMELINE_STEPS */
  timelineStep?: unknown;
  /** The status in words. Which of the two is filled in varies. */
  step?: unknown;
  title?: unknown;
  receiptDateUtc?: unknown;
}

/**
 * Codes that say more than the timeline step. Deliberately missing, as they are often misread:
 * - TT_DWP comes before the parcel reaches a DHL warehouse (TT_MAG), it isn't out for delivery
 * - TT_OP can also mean that the parcel waits at a pickup point, so it doesn't prove a delivery
 */
const CODES: Record<string, PackageStatusName> = {
  TT_DOR: 'Delivered',
  TT_AWI: 'PickUp',
  TT_ZWN: 'Undelivered', // Returning to the sender
  TT_DOR_ZWN: 'Undelivered', // Returned to the sender
  TT_DELAY_KUR: 'Alert',
  TT_DELAY_MAG: 'Alert',
  TT_ZGN: 'Alert', // Lost
  TT_LIK: 'Alert', // Disposed of
  SP_CN: 'Alert', // Cancelled
};

const TIMELINE_STEPS: Record<string, PackageStatusName> = {
  None: 'InTransit', // Being prepared by the sender
  Sent: 'InTransit',
  Route: 'InTransit',
  Delivery: 'InTransit',
  Delivered: 'Delivered',
  ReturnToSender: 'Undelivered',
  DeliveredToSender: 'Undelivered',
  Resigned: 'Alert', // Withdrawn by the sender
  Error: 'Alert',
};

/** Solves the portal's Altcha challenge. Each solution is good for one request. */
function solveChallenge({ algorithm, challenge, salt, signature, maxnumber }: Challenge): string {
  if (algorithm !== 'SHA-256') throw new Error(`DHL uses an unknown challenge: ${algorithm}`);

  for (let number = 0; number <= Math.min(maxnumber, MAX_ATTEMPTS); number++) {
    if (createHash('sha256').update(`${salt}${number}`).digest('hex') === challenge) {
      const solution = { algorithm, challenge, number, salt, signature };
      return Buffer.from(JSON.stringify(solution)).toString('base64');
    }
  }
  throw new Error('DHL sent a challenge without a solution');
}

async function request(path: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(`${API_URL}${path}`, init);
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${path}`);
  return response.json();
}

async function fetchShipments(trackingNumber: string, signal: AbortSignal): Promise<Shipment[]> {
  const challenge = await request('/auth/captcha/challenge', { headers: HEADERS, signal });
  const body = {
    number1: trackingNumber,
    'captcha-payload': solveChallenge(challenge as Challenge),
  };
  const results = await request('/shipment/status', {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  const result = Array.isArray(results)
    ? results.find(({ number }) => number === trackingNumber)
    : undefined;
  if (!Array.isArray(result?.shipments)) throw new Error('DHL response has no shipments');
  return result.shipments;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function mapStatus(code: string, step: string, description: string): PackageStatusName {
  // A code or step we do not know yet is still progress
  const status = CODES[code] ?? TIMELINE_STEPS[step] ?? 'InTransit';
  // The timeline has no step of its own for a parcel in a locker or at a pickup point. DHL may
  // answer in Polish if it has no translation.
  const isWaiting = step === 'Delivery' && /\b(waiting|ready|czeka|oczekuje)\b/i.test(description);
  return status === 'InTransit' && isWaiting ? 'PickUp' : status;
}

export const dhlPolandProvider: TrackingProvider = {
  id: 'dhl-pl',
  carriers: [100226], // DHL Parcel (PL)
  // Waybills. The API takes some other numbers too, but those are untested.
  supports: ({ trackingNumber }) => /^\d{11}$/.test(trackingNumber),

  async track({ trackingNumber }, signal) {
    const shipments = await fetchShipments(trackingNumber, signal);
    if (shipments.length === 0) return null;

    const shipment = shipments.find(({ shipmentNumber }) => shipmentNumber === trackingNumber);
    if (!shipment) throw new Error('DHL returned a different shipment');

    const code = text(shipment.status);
    if (!code) throw new Error('DHL shipment has no status');
    const description = text(shipment.step) ?? text(shipment.title) ?? code;
    const status = mapStatus(code, text(shipment.timelineStep) ?? '', description);

    return {
      status,
      events: [
        {
          time: status === 'Delivered' ? text(shipment.receiptDateUtc) : undefined,
          description,
        },
      ],
    };
  },
};
