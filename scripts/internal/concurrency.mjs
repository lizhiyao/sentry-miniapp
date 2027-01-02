import { availableParallelism } from 'node:os';

/**
 * 计算校验脚本的有界并发数；支持通过 SENTRY_CHECK_CONCURRENCY 显式覆盖。
 */
export function resolveCheckConcurrency(maxDefault = 6) {
  const raw = (process.env.SENTRY_CHECK_CONCURRENCY ?? '').trim();
  if (/^\d+$/.test(raw)) {
    const configured = Number(raw);
    if (Number.isSafeInteger(configured) && configured >= 1) {
      return configured;
    }
  }
  return Math.max(1, Math.min(maxDefault, availableParallelism()));
}

/**
 * 以有界并发执行异步任务，保留输入顺序并在首个失败时停止派发新任务。
 *
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(items.length || 1, Math.floor(concurrency) || 1));
  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;

  async function runWorker() {
    while (!failed && nextIndex < items.length) {
      const current = nextIndex++;
      try {
        results[current] = await worker(items[current], current);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
