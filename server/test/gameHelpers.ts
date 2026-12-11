process.env.ARGON2_MEMORY_KIB = process.env.ARGON2_MEMORY_KIB ?? '1024';

import WebSocket from 'ws';
import { createItem } from '../src/db/repos/itemRepo';
import { skillsOf } from '../src/skills/index';
import type { FactionKey } from '@xj/shared/config/types';
import { PROTOCOL_VERSION } from '@xj/shared/index';
import { decodeFrame, encodeFrame, type Frame } from '@xj/shared/protocol/codec';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { hashPassword } from '../src/auth/passwords';
import type { BackgroundKey } from '../src/character/characterService';
import { openDb, type Db } from '../src/db/db';
import { insertAccount } from '../src/db/repos/accountRepo';
import { GameServer } from '../src/game';
import { pack, seededRng } from './helpers';

export const map = loadStarMap();

export async function startGame(o: { tickMs?: number; db?: Db } = {}): Promise<{ game: GameServer; port: number; db: Db }> {
  const db = o.db ?? (await openDb({ kind: 'pglite', dataDir: null }));
  const game = new GameServer({ port: 0, pack, map, db, tickMs: o.tickMs ?? 50, rng: seededRng(3), log: () => {} });
  const port = await game.start();
  return { game, port, db };
}

/** 手动推进 n 步（startGame({ tickMs: 0 }) 时用）。每步之间让出事件循环，处理客户端消息。 */
export async function tickN(game: GameServer, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await game.tick();
    await new Promise((r) => setImmediate(r));
  }
}

/** 推进直到条件成立（最多 max 步），返回用了多少步。 */
export async function tickUntil(game: GameServer, pred: () => boolean, max = 600): Promise<number> {
  for (let i = 0; i < max; i++) {
    if (pred()) return i;
    await tickN(game, 1);
  }
  throw new Error(`推进 ${max} 步后条件仍不成立`);
}

export async function stopGame(g: { game: GameServer; db: Db }): Promise<void> {
  await g.game.shutdown();
  await g.db.close();
}

let seq = 0;
/** 直接建好已激活账号和角色（出生在出身势力新手站，座舰「启程」停靠中）。 */
/** M0～M3 测试用到的技能（按 3 级；M2 工程决定 1 / M3 工程决定 1 的口径） */
export const M3_TEST_SKILLS: Record<string, number> = maxByKey(
  [
    ...['trade', 'wholesale', 'tycoon', 'brokerage', 'taxation', 'remote_trading', 'refining', 'manufacturing', 'remote_management', 'contracting', 'mining', 'offense_command', 'defense_command', 'mobility_command', 'logistics_command', 'tactical_command', 'fleet_coordination'],
    // 各舰级驾驶（舰体加成按 3 级，同 M0 口径）
    ...Object.values(pack.skills)
      .filter((d) => d.effects.some((e) => e.stat === 'ship.pilot'))
      .map((d) => d.key),
  ]
    .map((k) => [k, 3] as [string, number])
    // 舰船和装备的技能需求（装配、换乘校验）：至少 3 级，要求更高的按要求
    .concat(
      [...Object.values(pack.ships), ...Object.values(pack.modules)]
        .flatMap((t) => t.requiredSkills ?? [])
        // 各舰级驾驶保持 3 级（舰体加成按 3 级，同 M0 口径），其他要求取 max(3, 要求)
        .filter((r) => !pack.skills[r.skill]?.effects.some((e) => e.stat === 'ship.pilot'))
        .map((r) => [r.skill, Math.max(3, r.level)] as [string, number]),
    ),
);

/** 同一技能取最高等级 */
function maxByKey(list: [string, number][]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of list) out[k] = Math.max(out[k] ?? 0, v);
  return out;
}

export async function makePlayer(
  game: GameServer, name: string, faction: FactionKey = 'xuanqiong', opts: { skills?: 'm3' | 'starter'; background?: BackgroundKey } = {},
) {
  const username = `p${++seq}_${Date.now()}@test.local`;
  const password = 'password-123';
  const acc = await insertAccount(game.db, { username, passwordHash: await hashPassword(password), status: 'active', role: 'player' });
  const c = await game.characters.create(acc.id, { name, faction, background: opts.background ?? 'military' });
  if ('code' in c) throw new Error(c.code);
  // M4 任务 8：技能改为真实等级；M0～M3 的测试按“技能统一 3 级”写，这里显式设好（M4 的测试用 skills: 'starter' 保留起步技能）
  if (opts.skills !== 'starter') {
    const r = await skillsOf(game).service.gmSetLevels(c.id, M3_TEST_SKILLS);
    if (r && 'code' in r) throw new Error(`设技能失败：${r.code}`);
  }
  // M2 的测试按“出生送绑定掘蚁 + 2 个采矿器”写（M4 拍板 5 改为教程奖励），这里照旧发
  if (opts.skills !== 'starter') {
    await game.db.tx(async (q) => {
      const where = { ownerId: c.id, locationType: 'hangar' as const, locationId: c.clone_base_station_id };
      await createItem(q, { ...where, typeKey: 'mining_ant', quantity: 1, packaged: true, bound: true }, 'CREATE');
      await createItem(q, { ...where, typeKey: 'miner_std', quantity: 2 }, 'CREATE');
    });
  }
  return { username, password, characterId: c.id };
}

/** 测试用客户端：HTTP 登录 → 换票据 → WebSocket → Hello。 */
export class TestClient {
  frames: Frame[] = [];
  ws!: WebSocket;
  closed = false;
  closeCode = 0;
  private seq = 1;

  static async connect(port: number, username: string, password: string, configVersion = pack.version, clientId?: string): Promise<TestClient> {
    const c = new TestClient();
    const login = await fetch(`http://localhost:${port}/api/login`, { method: 'POST', body: JSON.stringify({ username, password }) });
    if (!login.ok) throw new Error(`登录失败 ${login.status}`);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const t = (await (await fetch(`http://localhost:${port}/api/ws-ticket`, { method: 'POST', headers: { cookie } })).json()) as { ticket: string };
    c.ws = new WebSocket(`ws://localhost:${port}/ws?ticket=${t.ticket}`);
    c.ws.binaryType = 'nodebuffer';
    c.ws.on('message', (d: Buffer) => c.frames.push(decodeFrame(new Uint8Array(d))));
    c.ws.on('close', (code) => {
      c.closed = true;
      c.closeCode = code;
    });
    await new Promise((r) => c.ws.once('open', r));
    const heartbeat=setInterval(()=>{if(c.ws.readyState===WebSocket.OPEN)c.send(MsgType.Ping);},5000);
    heartbeat.unref();
    c.ws.once('close',()=>clearInterval(heartbeat));
    c.send(MsgType.Hello, { protocol: PROTOCOL_VERSION, configVersion, ...(clientId ? { clientId } : {}) });
    return c;
  }

  send(type: MsgType, payload?: unknown): number {
    const seq = this.seq++;
    this.ws.send(encodeFrame(type, seq, payload));
    return seq;
  }

  /** 用指定序号发送（模拟断线后按原序号重发）并等回应。 */
  async requestAt(seq: number, type: MsgType, payload?: unknown): Promise<Frame> {
    this.ws.send(encodeFrame(type, seq, payload));
    return this.waitFor((f) => f.seq === seq && (f.type === MsgType.Ok || f.type === MsgType.Error));
  }

  /** 发送并等回应（Ok 或 Error）。 */
  async request(type: MsgType, payload?: unknown): Promise<Frame> {
    const seq = this.send(type, payload);
    return this.waitFor((f) => f.seq === seq);
  }

  async waitFor(pred: (f: Frame) => boolean, ms = 5000, from = 0): Promise<Frame> {
    const start = Date.now();
    for (;;) {
      const f = this.frames.slice(from).find(pred);
      if (f) return f;
      if (Date.now() - start > ms) throw new Error('等待消息超时');
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /** 等待“之后”才到的消息（忽略已收到的）。 */
  waitNext(pred: (f: Frame) => boolean, ms = 5000): Promise<Frame> {
    return this.waitFor(pred, ms, this.frames.length);
  }

  close(): void {
    this.ws.close();
  }
}
