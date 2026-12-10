#!/bin/sh
# 把 Compose 参数原样传入，例如 --env-file .env.staging。
set -u
failed=0

if ! docker compose "$@" exec -T db pg_isready -h 127.0.0.1 -U xj -d xj; then
    echo 'db: PostgreSQL 不可用' >&2
    failed=1
fi

if ! docker compose "$@" exec -T game node --input-type=module - "${XJ_MAX_STEP_MS:-600}" <<'JS'
try {
  const limit = Number(process.argv[2]);
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('XJ_MAX_STEP_MS 必须是正数');
  const response = await fetch('http://127.0.0.1:3001/status', { signal: AbortSignal.timeout(4000) });
  const { ready, checks, stepMsAvg, stepMsMax, coreStepMsMax, failedSteps } = await response.json();
  console.log('game:', JSON.stringify({ ready, checks, stepMsAvg, stepMsMax, coreStepMsMax, failedSteps }));
  if (stepMsMax > limit) console.error(`game: 完整模拟步 ${stepMsMax.toFixed(1)} ms 超过 ${limit} ms`);
  if (!response.ok || !ready || stepMsMax > limit) process.exitCode = 1;
} catch (error) {
  console.error('game:', error.message);
  process.exitCode = 1;
}
JS
then
    failed=1
fi

if ! docker compose "$@" exec -T web wget -q -T 5 -O /dev/null http://127.0.0.1/status; then
    echo 'web: 无法通过 Nginx 访问就绪接口' >&2
    failed=1
fi

if ! docker compose "$@" exec -T backup sh /usr/local/bin/xj-backup --check; then
    echo 'backup: 本维护日快照不可用' >&2
    failed=1
fi

if [ -n "${XJ_PUBLIC_STATUS_URL:-}" ] && ! curl -fsS --max-time 10 -o /dev/null "$XJ_PUBLIC_STATUS_URL"; then
    echo '入口: 对外就绪接口不可用' >&2
    failed=1
fi

exit "$failed"
