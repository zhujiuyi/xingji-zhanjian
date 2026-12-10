import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const [address, duration = '86400', interval = '60'] = process.argv.slice(2);
assert.ok(address, 'Usage: node tools/rehearsals/watchStack.mjs <loopback status URL> [duration seconds] [sample seconds]');
const statusUrl = new URL(address);
assert.ok(['http:', 'https:'].includes(statusUrl.protocol));
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(statusUrl.hostname), 'Use a loopback rehearsal stack');
assert.equal(statusUrl.pathname, '/status');
assert.ok(!statusUrl.username && !statusUrl.password && !statusUrl.search && !statusUrl.hash);

const durationMs = Number(duration) * 1000;
const intervalMs = Number(interval) * 1000;
const maxStepMs = Number(process.env.XJ_MAX_STEP_MS ?? 600);
assert.ok(Number.isSafeInteger(durationMs) && durationMs > 0);
assert.ok(Number.isSafeInteger(intervalMs) && intervalMs > 0 && intervalMs <= durationMs);
assert.ok(Number.isFinite(maxStepMs) && maxStepMs > 0);

const startedAt = Date.now();
const deadline = startedAt + durationMs;
const log = (event, record) => console.log(JSON.stringify({ event, at: new Date().toISOString(), ...record }));
log('start', { address: statusUrl.href, durationMs, intervalMs, maxStepMs });

let previousSampleAt;
let previousTime;
let samples = 0;
let failingSamples = 0;
let peakMemoryMb = 0;
let peakStepMs = 0;

while (true) {
  const sampledAt = Date.now();
  const issues = [];
  const gapMs = previousSampleAt == null ? 0 : sampledAt - previousSampleAt;
  if (gapMs > intervalMs * 2 + 5000) issues.push('sampling gap');
  previousSampleAt = sampledAt;
  let sample;
  try {
    const response = await fetch(statusUrl, { signal: AbortSignal.timeout(5000), redirect: 'error' });
    const status = await response.json();
    const { ready, checks, world, time, stepMsAvg, stepMsMax, coreStepMsMax, failedSteps, memoryMb, online, lastStepAt } = status;
    sample = { http: response.status, ready, checks, world, time, stepMsAvg, stepMsMax, coreStepMsMax, failedSteps, memoryMb, online, lastStepAt };
    if (!response.ok || !ready) issues.push('stack unavailable');
    if (!Number.isFinite(time) || time < previousTime || (time === previousTime && gapMs >= 5000)) {
      issues.push('simulation counter stalled or reset');
    }
    if (!Number.isFinite(stepMsMax) || stepMsMax > maxStepMs) issues.push('slow or unknown simulation step');
    if (failedSteps !== 0) issues.push('simulation errors');
    previousTime = time;
    if (Number.isFinite(memoryMb)) peakMemoryMb = Math.max(peakMemoryMb, memoryMb);
    if (Number.isFinite(stepMsMax)) peakStepMs = Math.max(peakStepMs, stepMsMax);
  } catch (error) {
    issues.push(error.message);
  }
  samples++;
  if (issues.length) failingSamples++;
  log('sample', { ...sample, issues });

  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) break;
  await delay(Math.min(intervalMs, remainingMs));
}

log('end', { elapsedMs: Date.now() - startedAt, samples, failingSamples, peakMemoryMb, peakStepMs });
if (failingSamples) process.exitCode = 1;
