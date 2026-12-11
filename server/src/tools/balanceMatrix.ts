/**
 * 战斗标定矩阵：并行运行 combatBalance，汇总巡洋舰克制、混编舰队与其他舰级的达标情况，并可与上一次结果对比生成偏差报告。
 * 用法：npm run balance:matrix -- [--suites cruiser,fleets,tiers] [--jobs 8] [--out <目录>] [--baseline <上次的 summary.json>]
 * 口径与《战斗与舰队审计》「调整与复跑口径」一致：巡洋舰 17 组种子 98800 起 120 个各换边；混编 50 舰种子 38100、120 舰种子 99400 各 12 个；
 * 其他舰级每级 36 组非镜像组合，种子 173100 起 50 个。
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';

const run = promisify(execFile);
const args = parseArgs({ options: {
  suites: { type: 'string', default: 'cruiser,fleets' }, jobs: { type: 'string' }, out: { type: 'string' }, baseline: { type: 'string' },
} }).values;

const CRUISER_MATCHES = ['zhenyue:chengxin', 'zhenyue:daiweina', 'zhenyue:qianliya', 'zhenyue:na_03', 'jianbi:zhaobi', 'jianbi:chengxin',
  'jianbi:qianliya', 'jianbi:ns_03', 'jianbi:na_03', 'zhaobi:daiweina', 'zhaobi:qianliya', 'zhaobi:ns_03', 'chengxin:daiweina',
  'chengxin:na_03', 'daiweina:ns_03', 'qianliya:ns_03', 'ns_03:na_03'];
const FACTIONS = ['xuanqiong', 'yaoguang', 'nomos', 'oseria'];
const TIERS: Record<string, string[]> = {
  frigate: ['shuzu', 'chilei', 'weiguang', 'jiying', 'fulei', 'nila', 'ns_01', 'na_01', 'shuttle_spear'],
  destroyer: ['pozhen', 'yingmen', 'liuying', 'luehong', 'keluo', 'dixi', 'ns_02', 'na_02', 'axe_halberd'],
  battlecruiser: ['tingjun', 'fengtai', 'chenhui', 'zhuguang', 'linenta', 'ruiluoen', 'ns_05', 'na_05', 'junu'],
  battleship: ['xuanjia', 'jintang', 'yaori', 'jinghu', 'weilaxi', 'kemona', 'ns_07', 'na_07', 'dizhu'],
  capital: ['zhenguo', 'xingying', 'tianguang', 'jiyue', 'suoermo', 'daixiya', 'ns_10', 'na_10', 'louchuan'],
  supercapital: ['qingtian', 'dique', 'yongzhou', 'haokong', 'yasitina', 'futiya', 'ns_20', 'na_20', 'jukun'],
};

interface Job { name: string; suite: 'cruiser' | 'fleets' | 'tiers'; args: string[] }
const suites = new Set(args.suites.split(','));
const jobs: Job[] = [];
if (suites.has('cruiser')) for (const m of CRUISER_MATCHES) jobs.push({ name: `cruiser__${m.replace(':', '-')}`, suite: 'cruiser', args: ['--tier', 'cruiser', '--pairs', '120', '--seed', '98800', '--match', m] });
if (suites.has('fleets')) for (let i = 0; i < FACTIONS.length; i++) for (let j = i + 1; j < FACTIONS.length; j++) {
  const pair = `${FACTIONS[i]}:${FACTIONS[j]}`;
  jobs.push({ name: `fleet120__${pair.replace(':', '-')}`, suite: 'fleets', args: ['--suite', 'fleets', '--factions', pair, '--size', '120', '--pairs', '12', '--seed', '99400'] });
  jobs.push({ name: `fleet50__${pair.replace(':', '-')}`, suite: 'fleets', args: ['--suite', 'fleets', '--factions', pair, '--size', '50', '--pairs', '12', '--seed', '38100'] });
}
if (suites.has('tiers')) for (const [tier, hulls] of Object.entries(TIERS)) for (let i = 0; i < hulls.length; i++) for (let j = i + 1; j < hulls.length; j++) {
  jobs.push({ name: `${tier}__${hulls[i]}-${hulls[j]}`, suite: 'tiers', args: ['--tier', tier, '--pairs', '50', '--seed', '173100', '--match', `${hulls[i]}:${hulls[j]}`] });
}
// 慢的先跑：120 舰混编、旗舰级
jobs.sort((a, b) => Number(b.name.startsWith('fleet120') || /^(super)?capital/.test(b.name)) - Number(a.name.startsWith('fleet120') || /^(super)?capital/.test(a.name)));

const { stdout: sha } = await run('git', ['rev-parse', '--short', 'HEAD']);
const outDir = resolve(args.out ?? join('data', `balance-${sha.trim()}`));
await mkdir(outDir, { recursive: true });
const concurrency = Math.max(1, Number(args.jobs ?? Math.max(1, cpus().length - 2)));
const results = new Map<string, { job: Job; data: any }>();
let next = 0, failed = 0;
const startedAt = Date.now();
async function worker() {
  while (next < jobs.length) {
    const job = jobs[next++];
    const file = join(outDir, `${job.name}.json`);
    try {
      const cached = JSON.parse(await readFile(file, 'utf8'));
      results.set(job.name, { job, data: cached });
      continue;
    } catch { /* 没有缓存，运行 */ }
    try {
      const { stdout } = await run(process.execPath, ['--import', 'tsx', 'server/src/tools/combatBalance.ts', ...job.args], { maxBuffer: 256 * 1024 * 1024 });
      await writeFile(file, stdout);
      results.set(job.name, { job, data: JSON.parse(stdout) });
      console.log(`完成 ${results.size}/${jobs.length} ${job.name}`);
    } catch (error) {
      failed++;
      console.error(`失败 ${job.name}: ${(error as Error).message.split('\n')[0]}`);
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));

const inBand = (rate: number | null) => rate != null && rate >= 0.6 && rate <= 0.65;
const rows = [...results.values()];
const cruiser = rows.filter(({ job }) => job.suite === 'cruiser').map(({ data }) => data.rows[0]).map((r: any) => ({
  key: `${r.a}:${r.b}`, favored: r.expected === 1 ? r.b : r.expected === 0 ? r.a : null, underdog: r.expected === 1 ? r.a : r.expected === 0 ? r.b : null,
  comparable: r.comparable, costGap: r.costGap, live: r.favoredWinRate, numeric: r.numericFavoredWinRate,
  agreement: r.consistency?.winnerAgreement ?? null, consistent: !!r.consistency?.meetsConsistency,
  timeouts: [r.live?.timeouts ?? 0, r.offline?.timeouts ?? 0],
}));
const fleets = rows.filter(({ job }) => job.suite === 'fleets').flatMap(({ data }) => data.rows).map((r: any) => ({
  key: `${r.sizePerSide}:${r.factions.join(':')}`, costGap: r.costGap, agreement: r.consistency?.winnerAgreement ?? null,
  lossGap: r.consistency?.lossShareGap ?? null, timeGap: r.consistency?.timeGap ?? null, consistent: !!r.consistency?.meetsConsistency,
  timeouts: [r.live?.timeouts ?? 0, r.offline?.timeouts ?? 0],
}));
const tiers: Record<string, { groups: number; consistent: number; directed: number; liveInBand: number; numericInBand: number; allTimeout: number }> = {};
for (const { job, data } of rows.filter(({ job }) => job.suite === 'tiers')) {
  const tier = job.name.split('__')[0];
  const r = data.rows[0];
  const t = tiers[tier] ??= { groups: 0, consistent: 0, directed: 0, liveInBand: 0, numericInBand: 0, allTimeout: 0 };
  t.groups++;
  if (r.consistency?.meetsConsistency) t.consistent++;
  if (r.comparable && r.expected != null) {
    t.directed++;
    if (inBand(r.favoredWinRate)) t.liveInBand++;
    if (inBand(r.numericFavoredWinRate)) t.numericInBand++;
  }
  const total = (side: any) => side ? side.winsA + side.winsB + side.draws + side.timeouts : 0;
  if (r.live?.timeouts && r.live.timeouts === total(r.live) && r.offline?.timeouts === total(r.offline)) t.allTimeout++;
}
const directed = cruiser.filter((c) => c.comparable && c.favored);
const summary = {
  commit: sha.trim(), configVersion: rows[0]?.data.configVersion ?? null, finishedAt: new Date().toISOString(), seconds: Math.round((Date.now() - startedAt) / 1000),
  failedJobs: failed,
  cruiser: { rows: cruiser, directed: directed.length, liveInBand: directed.filter((c) => inBand(c.live)).length,
    numericInBand: directed.filter((c) => inBand(c.numeric)).length, consistent: cruiser.filter((c) => c.consistent).length },
  fleets: { rows: fleets, consistent: fleets.filter((f) => f.consistent).length },
  tiers,
};
await writeFile(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));

const pct = (x: number | null | undefined) => (x == null ? '—' : `${(x * 100).toFixed(2)}%`);
const baseline = args.baseline ? JSON.parse(await readFile(args.baseline, 'utf8')) as typeof summary : null;
const delta = (now: number | null, before: number | null | undefined) => (now == null || before == null ? '' : ` (${now >= before ? '+' : ''}${((now - before) * 100).toFixed(1)})`);
const lines: string[] = [`# 战斗标定矩阵 ${summary.commit}（配置 ${summary.configVersion}）`, '', `用时 ${summary.seconds} 秒，失败任务 ${failed} 个。${baseline ? `对比基线 ${baseline.commit}（括号内为百分点变化）。` : ''}`, ''];
if (cruiser.length) {
  const b = new Map((baseline?.cruiser.rows ?? []).map((r) => [r.key, r]));
  lines.push(`## 巡洋舰（近等造价有克制 ${summary.cruiser.directed} 组：实时达标 ${summary.cruiser.liveInBand}，数值达标 ${summary.cruiser.numericInBand}；一致性通过 ${summary.cruiser.consistent}/${cruiser.length}）`, '',
    '| 对局（优势方在前） | 价差 | 实时 | 数值 | 逐场一致 | 一致性 | 超时 |', '|---|---:|---:|---:|---:|:-:|:-:|');
  for (const c of cruiser) {
    const before = b.get(c.key);
    lines.push(`| ${c.favored ? `${c.favored} vs ${c.underdog}` : c.key} | ${(c.costGap * 100).toFixed(1)}% | ${pct(c.live)}${delta(c.live, before?.live)} | ${pct(c.numeric)}${delta(c.numeric, before?.numeric)} | ${pct(c.agreement)} | ${c.consistent ? '✓' : '✗'} | ${c.timeouts.join('·')} |`);
  }
  lines.push('');
}
if (fleets.length) {
  const b = new Map((baseline?.fleets.rows ?? []).map((r) => [r.key, r]));
  lines.push(`## 混编舰队（通过 ${summary.fleets.consistent}/${fleets.length}）`, '', '| 规模:阵营 | 价差 | 胜方一致 | 损失差 | 时长差 | 超时 | 通过 |', '|---|---:|---:|---:|---:|:-:|:-:|');
  for (const f of fleets.sort((x, y) => x.key.localeCompare(y.key))) {
    lines.push(`| ${f.key} | ${(f.costGap * 100).toFixed(1)}% | ${pct(f.agreement)}${delta(f.agreement, b.get(f.key)?.agreement)} | ${pct(f.lossGap)} | ${pct(f.timeGap)} | ${f.timeouts.join('·')} | ${f.consistent ? '✓' : '✗'} |`);
  }
  lines.push('');
}
if (Object.keys(tiers).length) {
  lines.push('## 其他舰级', '', '| 舰级 | 组数 | 一致性通过 | 近等造价有克制 | 实时达标 | 数值达标 | 两模式全超时 |', '|---|---:|---:|---:|---:|---:|---:|');
  for (const [tier, t] of Object.entries(tiers)) lines.push(`| ${tier} | ${t.groups} | ${t.consistent} | ${t.directed} | ${t.liveInBand} | ${t.numericInBand} | ${t.allTimeout} |`);
  lines.push('');
}
await writeFile(join(outDir, 'summary.md'), lines.join('\n'));
console.log(`汇总已写入 ${join(outDir, 'summary.md')}`);
if (failed) process.exitCode = 1;
