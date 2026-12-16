import { PackageStatus } from './types';

export type PackageStatusName = keyof typeof PackageStatus;

// 17Track's v2.4 status names that have no PackageStatus member of the same name
const ALIASES: Record<string, PackageStatusName> = {
  InfoReceived: 'InTransit',
  OutForDelivery: 'InTransit',
  AvailableForPickup: 'PickUp',
  DeliveryFailure: 'Undelivered',
  Exception: 'Alert',
};

export function toStatusName(status: string | null | undefined): PackageStatusName {
  if (!status) return 'NotFound';
  if (status in ALIASES) return ALIASES[status];
  // Numeric enums also contain reverse mappings ("10" -> "InTransit"), so check the value type
  return typeof PackageStatus[status as PackageStatusName] === 'number'
    ? (status as PackageStatusName)
    : 'NotFound';
}
