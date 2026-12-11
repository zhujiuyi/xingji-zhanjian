import { afterAll, beforeAll, expect, it } from 'vitest';
import type { KeybindsView } from '@xj/shared/input/keybinds';
import { MsgType } from '@xj/shared/protocol/messages';
import type { Db } from '../src/db/db';
import type { GameServer } from '../src/game';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db };
const clients: TestClient[] = [];

beforeAll(async () => {
  g = await startGame({ tickMs: 0 });
});
afterAll(async () => {
  for (const c of clients) c.ws.close();
  await stopGame(g);
});

it('keybinds save and query round trip per account, reserved key rejected', async () => {
  const p = await makePlayer(g.game, '键位试飞员', 'xuanqiong', { skills: 'starter' });
  const a = await TestClient.connect(g.port, p.username, p.password);
  clients.push(a);
  await a.waitFor((f) => f.type === MsgType.SystemEnter);

  const empty = await a.request(MsgType.KeybindsQuery);
  expect(empty.type).toBe(MsgType.Ok);
  expect((empty.payload as KeybindsView).overrides).toEqual({});

  // 与默认相同的项（Alt+H）不存；大小写规范化
  const saved = await a.request(MsgType.SaveKeybinds, { overrides: { 'window.assets': 'alt+a', 'window.inventory': 'Alt+H', 'flight.stop': null } });
  expect(saved.type, JSON.stringify(saved.payload)).toBe(MsgType.Ok);
  expect((saved.payload as KeybindsView).overrides).toEqual({ 'window.assets': 'Alt+A', 'flight.stop': null });

  const reserved = await a.request(MsgType.SaveKeybinds, { overrides: { 'window.assets': 'Alt+D' } });
  expect(reserved.type).toBe(MsgType.Error);
  expect(reserved.payload).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'reserved', action: 'window.assets' } });

  // 被拒绝的保存不影响已存的键位；重新连接后仍在（按账号保存）
  a.ws.close();
  const b = await TestClient.connect(g.port, p.username, p.password);
  clients.push(b);
  await b.waitFor((f) => f.type === MsgType.SystemEnter);
  const again = await b.request(MsgType.KeybindsQuery);
  expect((again.payload as KeybindsView).overrides).toEqual({ 'window.assets': 'Alt+A', 'flight.stop': null });
  const [row] = await g.db.query<{ n: number }>(`select count(*)::int as n from account_keybinds`);
  expect(row.n).toBe(1);
});
