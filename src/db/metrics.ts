import type { Executor } from './client.js';
import { metrics, type MetricKind } from './schema.js';

// NEG-01: anonymous counters (no phone, no name) for the statistics page.
export async function recordMetric(
  db: Executor,
  tenantId: string,
  kind: MetricKind,
  value = 1,
): Promise<void> {
  await db.insert(metrics).values({ tenantId, kind, value });
}
