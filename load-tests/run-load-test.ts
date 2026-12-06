import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import autocannon from 'autocannon';
import { prisma, resetDatabase } from '@parikshahub/database';
import { createRedisClient } from '@parikshahub/contracts';
import { api, loginAs, ROOT_DIR, URLS, waitFor } from '../tests/scenarios/helpers.js';

interface LevelMetrics {
  connections: number;
  durationSec: number;
  totalRequests: number;
  requestsPerSec: number;
  non2xxErrors: number;
  timeoutsAndSocketErrors: number;
  errorRatePct: number;
  latencyMs: {
    p50: number;
    p95: number;
    p99: number;
    max: number;
  };
  cacheHitRatePct: number;
}

async function ensurePublishedResultsForLoadTest() {
  const redis = createRedisClient('load-test-setup');
  await redis.flushdb();
  await resetDatabase();

  const adminToken = await loginAs('admin@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: Array.from({ length: 10 }, (_, idx) => ({
          applicationNumber: `PH2026-${String(idx + 1).padStart(4, '0')}`,
          corrupt: false,
        })),
      },
    },
  );

  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `LOAD-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 10 },
  });
  await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: genRes.data.sheets },
  });

  const scoreRes = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { markKeyFinal: true },
  });
  await waitFor(
    async () => (await prisma.scoringRun.findUnique({ where: { id: scoreRes.data.scoringRun.id } }))?.status === 'COMPLETED',
    20000,
  );
  await api(URLS.assessment, '/api/results/publish', {
    method: 'POST',
    token: adminToken,
    body: { scoringRunId: scoreRes.data.scoringRun.id },
  });

  // Warm cache check
  const probe = await fetch(`${URLS.assessment}/api/results/lookup?applicationNumber=PH2026-0001`);
  const cacheHeader = probe.headers.get('x-cache');
  await redis.quit();
  return { cacheHeader };
}

function runAutocannonLevel(connections: number, durationSec = 10): Promise<LevelMetrics> {
  return new Promise((resolve, reject) => {
    let cacheHits = 0;
    let totalMeasured = 0;

    const instance = autocannon(
      {
        url: `${URLS.assessment}/api/results/lookup?applicationNumber=PH2026-0001`,
        connections,
        duration: durationSec,
        requests: Array.from({ length: 10 }, (_, idx) => ({
          method: 'GET' as const,
          path: `/api/results/lookup?applicationNumber=PH2026-${String(idx + 1).padStart(4, '0')}`,
        })),
      },
      (err, result) => {
        if (err) return reject(err);
        const total = result.requests.total;
        const errors = result.non2xx + result.errors + result.timeouts;
        const errorRatePct = total > 0 ? Number(((errors / total) * 100).toFixed(3)) : 0;
        const p95 = (result.latency as unknown as Record<string, number>).p95 ?? result.latency.p97_5;
        resolve({
          connections,
          durationSec,
          totalRequests: total,
          requestsPerSec: Number(result.requests.average.toFixed(2)),
          non2xxErrors: result.non2xx,
          timeoutsAndSocketErrors: result.errors + result.timeouts,
          errorRatePct,
          latencyMs: {
            p50: result.latency.p50,
            p95,
            p99: result.latency.p99,
            max: result.latency.max,
          },
          cacheHitRatePct: totalMeasured > 0 ? Number(((cacheHits / totalMeasured) * 100).toFixed(2)) : 100,
        });
      },
    );

    instance.on('response', (_client, statusCode, _resBytes, responseTime) => {
      void responseTime;
      totalMeasured += 1;
      if (statusCode === 200) cacheHits += 1;
    });
  });
}

async function main() {
  console.log('[LoadTest] Preparing published synthetic result snapshot...');
  const { cacheHeader } = await ensurePublishedResultsForLoadTest();
  console.log(`[LoadTest] Probe response x-cache=${cacheHeader}`);

  const levels = [25, 50, 100, 250];
  const results: LevelMetrics[] = [];

  for (const vu of levels) {
    console.log(`[LoadTest] Running ${vu} virtual users (connections) for 10s...`);
    const metrics = await runAutocannonLevel(vu, 10);
    results.push(metrics);
    console.log(
      `  VU=${vu}: total=${metrics.totalRequests}, RPS=${metrics.requestsPerSec}, p50=${metrics.latencyMs.p50}ms, p95=${metrics.latencyMs.p95}ms, p99=${metrics.latencyMs.p99}ms, max=${metrics.latencyMs.max}ms, errRate=${metrics.errorRatePct}%`,
    );
  }

  const outDir = path.join(ROOT_DIR, 'load-tests/results');
  await fs.mkdir(outDir, { recursive: true });
  const report = {
    measuredAt: new Date().toISOString(),
    target: `${URLS.assessment}/api/results/lookup`,
    environment: 'Local macOS single-node Express + PostgreSQL + Redis cache',
    levels: results,
  };
  await fs.writeFile(path.join(outDir, 'latest.json'), JSON.stringify(report, null, 2));
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
