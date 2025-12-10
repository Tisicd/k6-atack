import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

// Custom metrics
export const latency = new Trend('http_req_duration_ms');
export const throughput = new Counter('http_reqs_total');
export const httpErrors = new Rate('http_errors');

const TARGET_URL = __ENV.TARGET_URL;

if (!TARGET_URL) {
  throw new Error('Environment variable TARGET_URL is required, e.g. TARGET_URL="http://my-alb-dns-name"');
}

export const options = {
  discardResponseBodies: true,
  thresholds: {
    http_req_duration: ['p(95)<800', 'p(99)<1500'], // very strict under stress
    http_req_failed: ['rate<0.05'], // less than 5% errors
    'http_errors': ['rate<0.10'],  // less than 10% HTTP error responses
  },
  scenarios: {
    intense_stress: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '30s', target: 1000 },
        { duration: '1m', target: 5000 },
        { duration: '2m', target: 10000 },
        { duration: '30s', target: 0 },
      ],
      gracefulRampDown: '30s',
    },
  },
};

export default function () {
  const res = http.get(TARGET_URL, {
    tags: { test_type: 'alb_stress' },
  });

  const ok = check(res, {
    'status is 2xx or 3xx': (r) => r.status >= 200 && r.status < 400,
  });

  // Register metrics
  latency.add(res.timings.duration);
  throughput.add(1);
  httpErrors.add(!ok);

  // Small sleep to avoid 100% tight loop (still very aggressive)
  sleep(0.1);
}






