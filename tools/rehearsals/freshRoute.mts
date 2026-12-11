// M8 P0 演练：不带夹具的全新角色只靠教程产出走完新手教程 22 步和一条入门路线（贸易），逐步记录游戏时间与资金。
// 运行：node --import tsx tools/rehearsals/freshRoute.mts
// 规则：所有状态变化都来自角色发出的协议消息和正常模拟；只读取服务端状态做断言与寻路；经济时钟只向前推进。
process.env.ARGON2_MEMORY_KIB = process.env.ARGON2_MEMORY_KIB ?? '1024';

import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep, setImmediate } from 'node:timers/promises';
import WebSocket from 'ws';
import { loadConfigPack } from '@xj/shared/config/pack';
import { PROTOCOL_VERSION } from '@xj/shared/index';
import { dist } from '@xj/shared/math/vec3';
import { decodeFrame, encodeFrame, type Frame } from '@xj/shared/protocol/codec';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { openDb } from '../../server/src/db/db';
import { balanceOf } from '../../server/src/db/repos/walletRepo';
import { GameServer } from '../../server/src/game';
import { initWorld } from '../../server/src/world/initWorld';

const pack = loadConfigPack();
/** 固定随机种子（线性同余），便于复跑 */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const map = loadStarMap();
const START = Date.UTC(2026, 11, 18, 4);
let clock = START;
const simErrors: string[] = [];
const db = await openDb({ kind: 'pglite', dataDir: null });
const gmEmail = 'fresh-route-gm@rehearsal.invalid';
const gmPassword = randomBytes(16).toString('hex');
await initWorld(db, map, { gmEmail, gmPassword });
const game = new GameServer({
  db, pack, map, port: 0, host: '127.0.0.1', prepareWorld: true, tickMs: 0, now: () => clock, rng: seeded(Number(process.env.XJ_SEED ?? 8)),
  log: (line) => { if (/出错|失败/.test(line)) simErrors.push(line.slice(0, 400)); },
});
const port = await game.start();
const base = `http://127.0.0.1:${port}`;

// ———— 工具 ————
const out = (o: unknown) => console.log(JSON.stringify(o));
class Blocked extends Error {
  constructor(readonly step: string, readonly reason: string, readonly evidence: unknown) { super(`${step}：${reason}`); }
}

/** 推进 n 秒模拟（每步 1 s 星系时间），经济时钟同步前进，定时任务照常执行 */
async function advance(n = 1): Promise<void> {
  for (let i = 0; i < n; i++) {
    clock += 1000;
    await game.tick();
    await game.scheduler.runDue(clock);
    await setImmediate();
  }
}
async function until(desc: string, pred: () => boolean | Promise<boolean>, maxSec: number): Promise<number> {
  for (let i = 0; i <= maxSec; i++) {
    if (await pred()) return i;
    await advance();
  }
  throw new Error(`${desc}：推进 ${maxSec} 秒后仍未达成`);
}
/** 经济时钟向前跳（制造、研究等现实时间等待）；模拟同步推进一步 */
async function jumpClock(toMs: number): Promise<void> {
  if (toMs > clock) clock = toMs;
  await game.tick();
  await game.scheduler.runDue(clock);
  await setImmediate();
}

// ———— 账号流程：GM 发邀请码 → 注册 → GM 激活 → 登录 → 建角 ————
const gmLogin = await fetch(`${base}/api/gm/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: gmEmail, password: gmPassword }) });
if (gmLogin.status !== 200) throw new Error(`GM 登录失败 ${gmLogin.status}`);
const gmCookie = gmLogin.headers.get('set-cookie')!.split(';')[0];
async function gmAct(action: Record<string, unknown>) {
  const r = await fetch(`${base}/api/gm/action`, { method: 'POST', headers: { cookie: gmCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ action, requestKey: randomUUID().replaceAll('-', '') }) });
  const v = await r.json() as { oneTimeValue?: string; code?: string };
  if (r.status !== 200) throw new Error(`GM ${String(action.kind)} 失败 ${r.status} ${v.code ?? ''}`);
  return v;
}
const email = 'fresh-route@rehearsal.invalid';
const password = randomBytes(12).toString('hex');
const FACTION = 'xuanqiong';
const BACKGROUND = process.env.XJ_BACKGROUND ?? 'wanderer';
const invite = (await gmAct({ kind: 'issueInvite' })).oneTimeValue!;
const reg = await fetch(`${base}/api/register`, { method: 'POST', body: JSON.stringify({ email, password, invite }) });
if (reg.status !== 200) throw new Error(`注册失败 ${reg.status} ${await reg.text()}`);
const [account] = await db.query<{ id: number; status: string }>(`select id, status from account where email = $1`, [email]);
await gmAct({ kind: 'activate', accountId: account.id });
const login = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ email, password }) });
if (login.status !== 200) throw new Error(`登录失败 ${login.status}`);
const cookie = login.headers.get('set-cookie')!.split(';')[0];
const created = await fetch(`${base}/api/character`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ name: '新航试炼生', faction: FACTION, background: BACKGROUND }) });
if (created.status !== 200) throw new Error(`建角失败 ${created.status} ${await created.text()}`);
const charId = ((await created.json()) as { id: number }).id;
const homeStation = (await game.characterOf(charId)).clone_base_station_id;

// ———— WebSocket 客户端（与正式客户端相同的帧格式） ————
const frames: Frame[] = [];
const ticket = ((await (await fetch(`${base}/api/ws-ticket`, { method: 'POST', headers: { cookie } })).json()) as { ticket: string }).ticket;
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${ticket}`);
ws.binaryType = 'nodebuffer';
ws.on('message', (d: Buffer) => frames.push(decodeFrame(new Uint8Array(d))));
await new Promise((r) => ws.once('open', r));
let seq = 1;
const send = (type: MsgType, payload?: unknown) => { const s = seq++; ws.send(encodeFrame(type, s, payload)); return s; };
const heartbeat = setInterval(() => { if (ws.readyState === WebSocket.OPEN) send(MsgType.Ping); }, 5000);
async function waitFrame(pred: (f: Frame) => boolean, ms = 8000, from = 0): Promise<Frame> {
  const t0 = Date.now();
  for (;;) {
    const f = frames.slice(from).find(pred);
    if (f) return f;
    if (Date.now() - t0 > ms) throw new Error('等待服务器消息超时');
    await sleep(5);
  }
}
send(MsgType.Hello, { protocol: PROTOCOL_VERSION, configVersion: pack.version });
await waitFrame((f) => f.type === MsgType.Welcome);
const sent: string[] = [];
/** 发指令并等回应；限流时按真实时间等 1 秒重发 */
async function tryReq(type: MsgType, payload?: unknown): Promise<Frame> {
  for (let i = 0; i < 5; i++) {
    const s = send(type, payload);
    const f = await waitFrame((x) => x.seq === s && (x.type === MsgType.Ok || x.type === MsgType.Error), 15000);
    if (f.type === MsgType.Error && (f.payload as { code?: string })?.code === 'RATE_LIMITED') { await sleep(1050); continue; }
    sent.push(MsgType[type]);
    return f;
  }
  throw new Error(`${MsgType[type]} 一直被限流`);
}
async function req<T = any>(type: MsgType, payload?: unknown): Promise<T> {
  const f = await tryReq(type, payload);
  if (f.type !== MsgType.Ok) throw new Error(`${MsgType[type]} 被拒：${JSON.stringify(f.payload)} 负载 ${JSON.stringify(payload)}`);
  return f.payload as T;
}

// ———— 只读状态 ————
const session = () => game.sessions.get(charId)!;
const located = () => { const id = session().shipId; return id != null ? game.universe.locate(id) : undefined; };
const myShip = () => located()!.ship;
const mySys = () => located()!.sys;
const wallet = () => balanceOf(db, 'character', charId);
async function contribution(): Promise<{ cumulative: number; available: number; rank: number }> {
  const v = await req<any>(MsgType.FactionQuery);
  return { cumulative: v.contribution?.cumulative ?? v.contribution?.total, available: v.contribution?.available, rank: v.rank };
}
async function skills(): Promise<any> { return req<any>(MsgType.SkillsQuery); }
async function tutorialView(): Promise<{ step: number; done: boolean } | null> { return (await req<any>(MsgType.MissionsQuery)).tutorial; }
const inv = (location: unknown) => req<any>(MsgType.InventoryQuery, { location });
const hangarItems = async (stationId = session().dockedStationId!) => (await inv({ kind: 'hangar', stationId })).items as any[];

// ———— 逐步记录 ————
const log: any[] = [];
let mark = { sim: 0, clock: START, wallet: 0, sent: 0 };
async function begin() { mark = { sim: game.universe.time, clock, wallet: await wallet(), sent: sent.length }; }
async function record(phase: string, step: string | number, key: string, how: string, extra: Record<string, unknown> = {}) {
  const w = await wallet();
  const c = await contribution();
  const sk = await skills();
  const row = {
    phase, step, key, how,
    simSeconds: Math.round(game.universe.time - mark.sim),
    clockSeconds: Math.round((clock - mark.clock) / 1000),
    walletBefore: mark.wallet, wallet: w, walletDelta: w - mark.wallet,
    contribution: c, reservePoints: sk.pool?.reserve,
    messages: summarize(sent.slice(mark.sent)),
    ...extra,
  };
  log.push(row);
  out(row);
}
function summarize(list: string[]) {
  const m: Record<string, number> = {};
  for (const k of list) m[k] = (m[k] ?? 0) + 1;
  return m;
}
async function tut(event: string): Promise<boolean> {
  return (await req<{ advanced: boolean }>(MsgType.TutorialEvent, { event })).advanced;
}
async function expectStep(n: number) {
  const t = await tutorialView();
  if (!t || t.step !== n || t.done) throw new Error(`教程应在第 ${n} 步，实际 ${JSON.stringify(t)}`);
}

let failure: unknown = null;
let ctx: any = {};
/** 真实操作做不到、只能靠教程窗口“我做完了”自报推进的步骤（XJ_STRICT=1 时遇到即停） */
const softBlocks: { step: string; reason: string; evidence: unknown }[] = [];
const STRICT = process.env.XJ_STRICT === '1';
function softBlock(step: string, reason: string, evidence: unknown) {
  softBlocks.push({ step, reason, evidence });
  out({ phase: 'blocked', step, reason, evidence, strict: STRICT });
  if (STRICT) throw new Blocked(step, reason, evidence);
}
const t0Sim = game.universe.time;
const t0Clock = clock;
try {
  out({ phase: 'setup', charId, faction: FACTION, background: BACKGROUND, homeStation, station: map.stations[homeStation].name, system: map.systems[map.stations[homeStation].systemId].name, wallet: await wallet() });
  const steps = await import('./freshRouteSteps.mts');
  await steps.run(ctx = {
    game, db, map, pack, charId, homeStation, Blocked,
    advance, until, jumpClock, req, tryReq, session, located, myShip, mySys, wallet, contribution, skills, tutorialView, inv, hangarItems,
    begin, record, tut, expectStep, softBlock, frames, waitFrame, now: () => clock, out, dist,
  });
} catch (e) {
  failure = e;
}
process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
let summary: any;
try { summary = {
  phase: 'summary',
  ok: failure == null && softBlocks.length === 0,
  completedWithSelfReport: failure == null && softBlocks.length > 0,
  softBlocks,
  blocked: failure instanceof Blocked ? { step: failure.step, reason: failure.reason, evidence: failure.evidence } : undefined,
  error: failure && !(failure instanceof Blocked) ? String((failure as Error).stack ?? failure).slice(0, 2000) : undefined,
  reached: log.at(-1) ? `${log.at(-1).phase} ${log.at(-1).step} ${log.at(-1).key}` : 'none',
  route: ctx.routeSummary ?? null,
  tutorialSimSeconds: log.filter((r) => r.phase === 'tutorial').reduce((n, r) => n + r.simSeconds, 0),
  tutorialClockSeconds: log.filter((r) => r.phase === 'tutorial').reduce((n, r) => n + r.clockSeconds, 0),
  totalSimSeconds: Math.round(game.universe.time - t0Sim),
  totalClockSeconds: Math.round((clock - t0Clock) / 1000),
  walletStart: 0,
  walletFinal: await wallet().catch(() => null),
  simErrors: simErrors.slice(0, 10),
  table: log.map((r) => ({ phase: r.phase, step: r.step, key: r.key, sim: r.simSeconds, clock: r.clockSeconds, delta: r.walletDelta, wallet: r.wallet })),
}; } catch (e) { summary = { phase: 'summary', ok: false, error: String(failure), summaryError: String(e) }; }
try { out(summary); } catch (e) { console.log(JSON.stringify({ phase: 'summary', ok: false, error: String((failure as Error)?.stack ?? failure), printError: String(e) })); }
clearInterval(heartbeat);
ws.close();
await game.shutdown();
await db.close();
process.exit(failure != null ? 1 : softBlocks.length ? 2 : 0);
