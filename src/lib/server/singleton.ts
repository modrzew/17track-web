const store = globalThis as unknown as { __trackerSingletons?: Map<string, unknown> };

/**
 * One instance per process. Next.js bundles the instrumentation hook and the API routes
 * separately, so plain module-level state would exist more than once.
 */
export function singleton<T>(key: string, create: () => T): T {
  const instances = (store.__trackerSingletons ??= new Map());
  if (!instances.has(key)) instances.set(key, create());
  return instances.get(key) as T;
}
