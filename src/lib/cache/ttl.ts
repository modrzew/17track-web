// Cache TTL in milliseconds (30 minutes)
export const CACHE_TTL = 30 * 60 * 1000;

/**
 * Check if cached data is still fresh (within TTL)
 * @param lastFetchedAt ISO date string of when we last fetched this data from the API
 * @returns true if cache is fresh, false if expired
 */
export function isCacheFresh(lastFetchedAt: string | undefined): boolean {
  if (!lastFetchedAt) return false;

  const lastFetch = new Date(lastFetchedAt).getTime();
  const now = Date.now();
  const age = now - lastFetch;

  return age < CACHE_TTL;
}
