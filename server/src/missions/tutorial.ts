import type { TutorialStepDef } from '@xj/shared/config/types';
import type { TutorialView } from '@xj/shared/missions/types';
import { whereIs } from '../asset/assetService';
import type { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { createItem } from '../db/repos/itemRepo';
import { addBalance } from '../db/repos/walletRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { cloneStationOf, periodic, savePeriodic, type PeriodicRow } from './repo';

/** 依赖探索的步骤（M4b 开放）：M4a 走到这里时自动完成并照发奖励（工程决定 10） */
export const TUTORIAL_LATER_KEYS = ['scan', 'probe', 'decode', 'restore'];

/**
 * 新手教程链（M4 任务 14；《成长、探索与 PvE 设计》6.2，拍板 5）：22 步按顺序做，每步完成发贡献（教程来源）、训练点（不计周上限）、
 * 游戏币和物品；22 步的贡献合计 1,000，毕业时正好升到公民。服务器看得见的条件（离站、停靠、装配）在这里核对，
 * 其余界面动作由客户端发 TutorialEvent。
 */
export class Tutorial {
  constructor(private readonly game: GameServer) {}

  private get steps(): TutorialStepDef[] {
    return this.game.pack.tutorial ?? [];
  }

  async row(q: Queryable, charId: number, now: number): Promise<PeriodicRow> {
    const r = await periodic(q, charId, 'tutorial', true);
    if (r) return r;
    const fresh: PeriodicRow = { character_id: charId, kind: 'tutorial', period_start: 0, data: { step: 1, done: false }, count: 0, claimed_at: null };
    await savePeriodic(q, fresh, now);
    return fresh;
  }

  view(r: PeriodicRow): TutorialView | null {
    const steps = this.steps;
    if (!steps.length) return null;
    const step = Number(r.data.step ?? 1);
    const done = !!r.data.done;
    const cur = steps[Math.min(step, steps.length) - 1];
    return { step: Math.min(step, steps.length), total: steps.length, title: cur.title, text: cur.text, done };
  }

  /** 角色完成了某个教程动作：是当前步就发奖励并前进；接下来是探索类步骤时一并自动完成 */
  async onEvent(q: Queryable, fx: Effects, charId: number, key: string, now: number): Promise<boolean> {
    const r = await this.row(q, charId, now);
    if (r.data.done) return false;
    let step = Number(r.data.step ?? 1);
    const cur = this.steps[step - 1];
    if (!cur || cur.key !== key || !(await this.check(q, charId, key))) return false;
    for (;;) {
      await this.reward(q, fx, charId, this.steps[step - 1], now);
      step++;
      const next = this.steps[step - 1];
      if (!next || !TUTORIAL_LATER_KEYS.includes(next.key)) break;
    }
    r.data = { ...r.data, step, done: step > this.steps.length };
    await savePeriodic(q, r, now);
    if (r.data.done) fx.note(charId, 'important', '新手教程毕业');
    return true;
  }

  /** 服务器能核对的完成条件 */
  private async check(q: Queryable, charId: number, key: string): Promise<boolean> {
    if (key === 'undock') return (await whereIs(q, charId)).docked == null;
    if (key === 'dock') return (await whereIs(q, charId)).docked != null;
    if (key === 'fit') {
      const [n] = await q.query<{ n: number }>(`select count(*)::int as n from ship_fitting f join ship s on s.id = f.ship_id where s.pilot_character_id = $1`, [charId]);
      return Number(n.n) > 0;
    }
    return true;
  }

  private async reward(q: Queryable, fx: Effects, charId: number, s: TutorialStepDef, now: number): Promise<void> {
    const ref = { type: 'tutorial', id: s.step };
    if (s.contribution > 0) await factionOf(this.game).grantContribution(q, charId, s.contribution, 'tutorial', ref);
    if (s.trainingPoints > 0) await skillsOf(this.game).grantPoints(q, charId, s.trainingPoints, 'tutorial', ref);
    if (s.coins) await addBalance(q, 'character', charId, s.coins, 'F02', ref, now);
    const station = s.items?.length ? await cloneStationOf(q, charId) : 0;
    for (const it of s.items ?? []) {
      const isShip = !!this.game.pack.ships[it.typeKey];
      await createItem(q, { typeKey: it.typeKey, quantity: it.quantity, ownerId: charId, locationType: 'hangar', locationId: station, packaged: isShip, bound: !!it.bound }, 'MISSION', now);
    }
    fx.push(charId, 'wallet', 'faction', 'inventory', 'missions');
    fx.after(() => void skillsOf(this.game).pushUpdate(charId));
    fx.note(charId, 'normal', `教程「${s.title}」完成：贡献 +${s.contribution}，训练点 +${s.trainingPoints.toLocaleString()}`);
  }
}
