import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '@xj/shared/index';
import { decodeFrame, encodeFrame, type Frame } from '@xj/shared/protocol/codec';
import { MsgType, type EntitySnapshot, type MotionUpdatePayload } from '@xj/shared/protocol/messages';
import { GameServer } from '../src/game';
import { pack, seededRng } from './helpers';

let game: GameServer | null = null;
afterEach(async () => {
  await game?.stop();
  game = null;
});

async function startGame(): Promise<number> {
  game = new GameServer({ port: 0, pack, tickMs: 50, rng: seededRng(3), log: () => {} });
  return game.start();
}

/** 测试用客户端：登录 → 换票据 → 连接 → Hello。 */
class TestClient {
  frames: Frame[] = [];
  ws!: WebSocket;
  closed = false;
  private seq = 1;

  static async connect(port: number, name: string, configVersion = pack.version): Promise<TestClient> {
    const c = new TestClient();
    const login = await fetch(`http://localhost:${port}/api/login`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const t = (await (await fetch(`http://localhost:${port}/api/ws-ticket`, { method: 'POST', headers: { cookie } })).json()) as {
      ticket: string;
    };
    c.ws = new WebSocket(`ws://localhost:${port}/ws?ticket=${t.ticket}`);
    c.ws.binaryType = 'nodebuffer';
    c.ws.on('message', (d: Buffer) => c.frames.push(decodeFrame(new Uint8Array(d))));
    c.ws.on('close', () => (c.closed = true));
    await new Promise((r) => c.ws.once('open', r));
    c.send(MsgType.Hello, { protocol: PROTOCOL_VERSION, configVersion });
    return c;
  }

  send(type: MsgType, payload?: unknown): number {
    const seq = this.seq++;
    this.ws.send(encodeFrame(type, seq, payload));
    return seq;
  }

  async waitFor(pred: (f: Frame) => boolean, ms = 3000): Promise<Frame> {
    const start = Date.now();
    for (;;) {
      const f = this.frames.find(pred);
      if (f) return f;
      if (Date.now() - start > ms) throw new Error('等待消息超时');
      await new Promise((r) => setTimeout(r, 10));
    }
  }
}

describe('network', () => {
  it('login → ticket → ws → Welcome', async () => {
    const port = await startGame();
    const c = await TestClient.connect(port, '甲');
    const w = await c.waitFor((f) => f.type === MsgType.Welcome);
    expect((w.payload as { playerName: string }).playerName).toBe('甲');
    const enter = await c.waitFor((f) => f.type === MsgType.SystemEnter);
    const ents = (enter.payload as { entities: EntitySnapshot[] }).entities;
    expect(ents.some((e) => e.celestial === 'star')).toBe(true);
    expect(ents.some((e) => e.standing === 'self')).toBe(true);
    expect(ents.filter((e) => e.standing === 'own')).toHaveLength(3);
    c.ws.close();
  });

  it('version mismatch rejected', async () => {
    const port = await startGame();
    const c = await TestClient.connect(port, '乙', 'badbadba');
    const e = await c.waitFor((f) => f.type === MsgType.Error);
    expect((e.payload as { code: string }).code).toBe('VERSION_MISMATCH');
  });

  it('approach command yields MotionUpdate', async () => {
    const port = await startGame();
    const c = await TestClient.connect(port, '丙');
    const w = await c.waitFor((f) => f.type === MsgType.Welcome);
    const myShip = (w.payload as { shipId: number }).shipId;
    const enter = await c.waitFor((f) => f.type === MsgType.SystemEnter);
    const gate = (enter.payload as { entities: EntitySnapshot[] }).entities.find((e) => e.celestial === 'stargate')!;
    const seq = c.send(MsgType.Approach, { target: gate.id });
    const ok = await c.waitFor((f) => f.seq === seq);
    expect(ok.type).toBe(MsgType.Ok);
    const mu = await c.waitFor(
      (f) =>
        f.type === MsgType.MotionUpdate &&
        (f.payload as MotionUpdatePayload).motions.some((m) => m.id === myShip && m.cmd.kind === 'approach'),
    );
    expect(mu).toBeDefined();
    c.ws.close();
  });

  it('reconnect takes over existing ship', async () => {
    const port = await startGame();
    const a = await TestClient.connect(port, '丁');
    const w1 = await a.waitFor((f) => f.type === MsgType.Welcome);
    const b = await TestClient.connect(port, '丁');
    const w2 = await b.waitFor((f) => f.type === MsgType.Welcome);
    expect((w2.payload as { shipId: number }).shipId).toBe((w1.payload as { shipId: number }).shipId);
    await new Promise((r) => setTimeout(r, 100));
    expect(a.closed).toBe(true);
    expect(game!.sys.ships().filter((s) => s.owner === '丁' && s.isPlayerShip)).toHaveLength(1);
    b.ws.close();
  });

  it('two clients see each other', async () => {
    const port = await startGame();
    const a = await TestClient.connect(port, '戊');
    const wa = await a.waitFor((f) => f.type === MsgType.Welcome);
    const b = await TestClient.connect(port, '己');
    await b.waitFor((f) => f.type === MsgType.Welcome);
    const aShip = (wa.payload as { shipId: number }).shipId;
    const enter = await b.waitFor((f) => f.type === MsgType.SystemEnter);
    const seen = (enter.payload as { entities: EntitySnapshot[] }).entities.find((e) => e.id === aShip);
    expect(seen?.standing).toBe('player');
    // A 下令后，B 收到 A 舰船的运动更新
    a.send(MsgType.MoveDirection, { dir: { x: 1, y: 0, z: 0 } });
    await b.waitFor(
      (f) =>
        f.type === MsgType.MotionUpdate &&
        (f.payload as MotionUpdatePayload).motions.some((m) => m.id === aShip && m.cmd.kind === 'direction'),
    );
    a.ws.close();
    b.ws.close();
  });

  it('rate limits more than 20 commands per second', async () => {
    const port = await startGame();
    const c = await TestClient.connect(port, '庚');
    await c.waitFor((f) => f.type === MsgType.Welcome);
    for (let i = 0; i < 25; i++) c.send(MsgType.SetSpeed, { frac: 0.5 });
    const e = await c.waitFor((f) => f.type === MsgType.Error);
    expect((e.payload as { code: string }).code).toBe('RATE_LIMITED');
    c.ws.close();
  });
});
