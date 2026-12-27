/**
 * Bounded concurrency for a list of independent async jobs.
 *
 * @module utils/concurrency
 */

/**
 * Run `job` for every item, at most `limit` at once, and wait for all of
 * them. A job's rejection is the job's own business: callers pass jobs that
 * handle their errors, and a rejection here is swallowed so one job never
 * stops the others.
 *
 * @param items - The items to process.
 * @param limit - The most jobs running at once (at least 1).
 * @param job   - The work for one item.
 */
export async function forEachWithLimit<T>(
  items: readonly T[],
  limit: number,
  job: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await job(item);
      } catch {
        // See the function's contract: jobs handle their own errors.
      }
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker);
  await Promise.all(workers);
}
