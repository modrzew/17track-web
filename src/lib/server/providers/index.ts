import { dhlPolandProvider } from './dhl-pl';
import { dummyProvider } from './dummy';
import { inpostProvider } from './inpost';
import type { TrackingProvider, TrackingRequest } from './types';

// Add new providers here. The first one that accepts a parcel wins.
export const providers: TrackingProvider[] = [
  ...(process.env.ENABLE_DUMMY_TRACKER === 'true' ? [dummyProvider] : []),
  inpostProvider,
  dhlPolandProvider,
];

export function getProvider(id: string): TrackingProvider | undefined {
  return providers.find(provider => provider.id === id);
}

export function findProvider(
  request: Omit<TrackingRequest, 'createdAt'>
): TrackingProvider | undefined {
  return providers.find(
    provider =>
      (provider.carriers === 'any' || provider.carriers.includes(request.carrier)) &&
      (provider.supports?.(request) ?? true)
  );
}
