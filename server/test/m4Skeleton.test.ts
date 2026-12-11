import { afterEach, describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { CORP_PERMISSIONS } from '@xj/shared/corp/types';
import { MISSION_TEMPLATES, MISSION_CATEGORY_OF } from '@xj/shared/missions/types';
import { SKILL_CATEGORIES } from '@xj/shared/skills/types';
import { RANK_KEYS } from '@xj/shared/faction/types';
import type { Db } from '../src/db/db';
import type { GameServer } from '../src/game';
import { WALLET_CODES } from '../src/economy/ledgerCodes';
import { makePlayer, startGame, stopGame, TestClient } from './gameHelpers';

let g: { game: GameServer; port: number; db: Db } | null = null;
const clients: TestClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  if (g) await stopGame(g);
  g = null;
});

const M4_TABLES = [
  'character_skill',
  'skill_queue',
  'training_pool',
  'training_ledger',
  'contribution_account',
  'contribution_ledger',
  'rank_record',
  'standing',
  'agent',
  'agent_player',
  'task_instance',
  'first_task_flag',
  'task_periodic',
  'story_progress',
  'signal',
  'site_state',
  'corp',
  'corp_member',
  'corp_role',
  'corp_application',
  'corp_leave',
  'corp_wallet_division',
  'corp_office',
  'corp_hangar_division',
  'contact',
  'contact_block',
];

describe('M4 骨架', () => {
  it('m4 message numbers stay in their ranges and are unique', () => {
    const vals = Object.values(MsgType).filter((v): v is number => typeof v === 'number');
    expect(new Set(vals).size).toBe(vals.length);
    const inRange = (lo: number, hi: number, keys: (keyof typeof MsgType)[]) =>
      keys.every((k) => typeof MsgType[k] === 'number' && (MsgType[k] as number) >= lo && (MsgType[k] as number) <= hi);
    expect(
      inRange(400, 409, ['SkillsQuery', 'SkillInject', 'SkillQueueEdit', 'SkillQueuePause', 'TrainingPointsApply', 'TrainingPurchase', 'SkillBookBuy', 'TrainingLedgerQuery', 'ImplantInstall']),
    ).toBe(true);
    expect(
      inRange(410, 419, ['FactionQuery', 'ContributionLedgerQuery', 'FactionShopQuery', 'FactionShopBuy', 'FactionDonateQuote', 'FactionDonate', 'FactionJoin', 'FactionLeave']),
    ).toBe(true);
    expect(
      inRange(420, 439, [
        'MissionsQuery',
        'AgentsQuery',
        'MissionAccept',
        'MissionDecline',
        'MissionAbandon',
        'MissionDeliver',
        'MissionTrack',
        'MissionDeploy',
        'GuideAction',
        'StorylineQuery',
        'StoryBranch',
        'TutorialEvent',
      ]),
    ).toBe(true);
    expect(
      inRange(440, 449, ['ScanSystem', 'ScanDirectional', 'ProbeLaunch', 'ProbeMove', 'ScanProbes', 'ProbeRecall', 'SignalsQuery', 'MinigameStart', 'MinigameStep', 'MinigameQuit']),
    ).toBe(true);
    expect(
      inRange(450, 459, ['CorpQuery', 'CorpCreate', 'CorpApply', 'CorpRecruit', 'CorpMemberAction', 'CorpRoleEdit', 'CorpWalletTransfer', 'CorpPoolTransfer', 'CorpSettings', 'CorpDisband']),
    ).toBe(true);
    expect(inRange(460, 469, ['ContactsQuery', 'ContactEdit', 'ContactBlock', 'ContactSearch'])).toBe(true);
    // 新推送类型
    expect([MsgType.MissionUpdate, MsgType.SignalUpdate, MsgType.SkillUpdate]).toEqual([230, 231, 232]);
    // 共享常量
    expect(MISSION_TEMPLATES).toHaveLength(14);
    expect(Object.keys(MISSION_CATEGORY_OF).sort()).toEqual([...MISSION_TEMPLATES].sort());
    expect(SKILL_CATEGORIES).toHaveLength(9);
    expect(RANK_KEYS).toHaveLength(8);
    expect(CORP_PERMISSIONS).toContain('hangar.take.6');
    expect(CORP_PERMISSIONS).toContain('wallet.take.4');
    expect(new Set(CORP_PERMISSIONS).size).toBe(CORP_PERMISSIONS.length);
    // M4 钱包流水代码（《经济与产业设计》9.1、9.2）
    for (const c of ['F02', 'F06', 'S05', 'S06', 'S15']) expect(WALLET_CODES).toContain(c);
  });

  it('m4 tables exist after migrations and modules register', async () => {
    g = await startGame();
    const rows = await g.db.query<{ table_name: string }>(
      `select table_name from information_schema.tables where table_schema = 'public' and table_name = any($1)`,
      [M4_TABLES],
    );
    expect(rows.map((r) => r.table_name).sort()).toEqual([...M4_TABLES].sort());
    const cols = await g.db.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_name = 'character' and column_name in ('loyalty', 'loyalty_changed_at')`,
    );
    expect(cols.map((c) => c.column_name).sort()).toEqual(['loyalty', 'loyalty_changed_at']);

    // 上线后发 characterOnline（M4 模块懒初始化用）；sendTo 能给在线角色推送 M4 消息
    const p = await makePlayer(g.game, '骨架测试员');
    const online: number[] = [];
    g.game.events.on('characterOnline', (e) => {
      online.push(e.charId);
    });
    const c = await TestClient.connect(g.port, p.username, p.password);
    clients.push(c);
    await c.waitFor((f) => f.type === MsgType.Welcome);
    await new Promise((r) => setTimeout(r, 20));
    expect(online).toEqual([p.characterId]);
    g.game.sendTo(p.characterId, MsgType.MissionUpdate, { removed: [1] });
    // 上线时教程“苏醒”会先推一次真实的 MissionUpdate（任务 14），这里等测试自己发的那条
    const f = await c.waitFor((x) => x.type === MsgType.MissionUpdate && (x.payload as { removed?: unknown }).removed != null);
    expect(f.payload).toEqual({ removed: [1] });

    // M4 事件可以收发
    const trained: string[] = [];
    g.game.events.on('skillTrained', (e) => {
      trained.push(`${e.skillKey}:${e.level}`);
    });
    await g.game.events.emit('skillTrained', { charId: p.characterId, skillKey: 'gunnery', level: 2 });
    expect(trained).toEqual(['gunnery:2']);
  });
});
