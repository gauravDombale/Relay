/* global config */
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter } from 'k6/metrics';

// Reads and starts runs at fixed rates, as many clients would. `npm run benchmark:api` puts the
// line `const config = …` in front, and checks afterwards that no accepted run is missing.

const { targets, input, starts, reads, seconds } = config;
const accepted = new Counter('accepted');
const unanswered = new Counter('unanswered');

const at = (rate, run) => ({
  exec: run,
  executor: 'constant-arrival-rate',
  rate,
  timeUnit: '1s',
  duration: `${seconds}s`,
  preAllocatedVUs: 50,
  maxVUs: 200,
});
const names = ['start', 'runs', 'run', 'tasks', 'events'];
export const options = {
  scenarios: { starting: at(starts, 'start'), reading: at(reads, 'read') },
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'max'],
  // Always true. k6 shows a metric for each name only if there is a limit for it.
  thresholds: Object.fromEntries(
    names.flatMap((name) => [
      [`http_req_duration{name:${name}}`, ['max>=0']],
      [`http_reqs{name:${name}}`, ['count>=0']],
    ]),
  ),
};

const next = () => {
  const index = exec.scenario.iterationInTest;
  return { index, target: targets[index % targets.length] };
};

export function start() {
  const { index, target } = next();
  const answer = http.post(target.url, JSON.stringify({ input }), {
    headers: { ...target.headers, 'idempotency-key': `k6-${index}` },
    timeout: '10s',
    tags: { name: 'start' },
  });
  if (answer.status === 202) accepted.add(1);
  if (answer.status === 0) unanswered.add(1);
}

export function read() {
  const { index, target } = next();
  const runs = `${target.base}/runs`;
  const pages = [
    ['runs', `${runs}?limit=50`],
    ['run', `${runs}/${target.run}`],
    ['tasks', `${runs}/${target.run}/tasks`],
    ['events', `${runs}/${target.run}/events?limit=100`],
  ];
  // Each tenant gets each page in turn.
  const [name, url] = pages[(index + Math.floor(index / targets.length)) % pages.length];
  http.get(url, { headers: target.headers, timeout: '10s', tags: { name } });
}

export const handleSummary = (data) => ({ stdout: JSON.stringify(data) });
