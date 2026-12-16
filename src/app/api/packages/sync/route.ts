import { migrateSupportedParcels } from '@/lib/server/handover';
import { errorResponse, okResponse } from '@/lib/server/responses';

// POST /api/packages/sync - Move parcels that have a built-in provider out of 17Track
export async function POST() {
  try {
    return okResponse({ migrated: await migrateSupportedParcels() });
  } catch (error) {
    return errorResponse(error, 'Failed to sync packages');
  }
}
