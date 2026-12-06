import http from 'k6/http';
import { check } from 'k6';

export const options = {
  stages: [
    { duration: '10s', target: 25 },
    { duration: '10s', target: 50 },
    { duration: '10s', target: 100 },
    { duration: '10s', target: 250 },
    { duration: '5s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
  },
};

const BASE = __ENV.ASSESSMENT_SERVICE_URL || 'http://127.0.0.1:4004';

export default function () {
  const idx = (__VU % 10) + 1;
  const appNo = `PH2026-${String(idx).padStart(4, '0')}`;
  const res = http.get(`${BASE}/api/results/lookup?applicationNumber=${appNo}`);
  check(res, {
    'status is 200': (r) => r.status === 200,
    'has normalisedMarks': (r) => r.json('result.normalisedMarks') !== undefined,
  });
}
