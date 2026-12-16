import type { Carrier } from '@/lib/types';
import carriersData from '@/lib/carriers.json';

const names = new Map((carriersData as Carrier[]).map(carrier => [carrier.key, carrier._name]));

export function getCarrierName(carrier: number): string {
  return names.get(carrier) ?? String(carrier);
}
