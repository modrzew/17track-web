// Next.js runs this once when the server starts
export async function register() {
  if (
    process.env.NEXT_RUNTIME === 'nodejs' &&
    process.env.NEXT_PHASE !== 'phase-production-build'
  ) {
    const { startScheduler } = await import('@/lib/server/scheduler');
    startScheduler();
  }
}
