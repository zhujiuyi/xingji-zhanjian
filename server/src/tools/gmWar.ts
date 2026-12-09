import { DAY_MS } from '@xj/shared/formulas/faction';
import { isPlayerFactionKey, playerFactionIdOf, type PolityKey } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { GameServer } from '../game';
import { updateSupplyState } from '../military/supplyRepo';
import { nationOf } from '../nation/index';
import { notifyOf } from '../notify/index';
import { siegeOf } from '../siege/index';
import { structuresOf } from '../structure/index';
import { warOf } from '../war/index';
import * as W from '../war/warStateRepo';
import type { M6GmModule } from './gmM6';

/**
 * M6 任务 12：跨模块的 GM 命令与测试辅助入口。在 commands 里精确认领命令名（优先于各模块的前缀），实现调各模块的服务接口；
 * 下面的 gm* 函数也给测试辅助（server/test/warHelpers.ts）直接用。都不能在事务里调用。
 */

const isFail = (r: unknown): r is Fail => !!r && typeof r === 'object' && 'code' in (r as object) && typeof (r as Fail).code === 'string';

/** nation-found：让角色所在军团正在部署的势力核心现在部署完成（跳过 72 小时），建国随之完成。返回建成的势力编号 */
export async function gmNationFound(game: GameServer, charId: number): Promise<number | null> {
  const [f] = await game.db.query<{ structure_id: number; corp_id: number }>(
    `select f.structure_id, f.corp_id from nation_founding f join corp_member m on m.corp_id = f.corp_id where m.character_id = $1 and f.status = 'deploying'`,
    [charId],
  );
  if (!f) throw new Error('角色所在军团没有正在部署的势力核心');
  await structuresOf(game).finishTimers(Number(f.structure_id));
  const N = nationOf(game);
  await N.service.idle();
  await N.founding.scan();
  await N.service.idle();
  const [pf] = await game.db.query<{ id: number }>(`select id from player_faction where main_corp_id = $1 and status = 'active'`, [Number(f.corp_id)]);
  return pf ? Number(pf.id) : null;
}

/** war-ready <战争编号>：跳过准备期，现在开战 */
export async function gmWarReady(game: GameServer, warId: number): Promise<boolean> {
  const M = warOf(game);
  await M.ensureLoaded();
  const now = game.now();
  const ok = await game.db.tx(async (q) => {
    const w = await W.warById(q, warId, true);
    if (!w || w.status === 'ended') return false;
    if (w.starts_at > now) await W.updateWar(q, warId, { starts_at: now }, now);
    return true;
  });
  if (!ok) return false;
  await M.state.reload();
  await M.scan(now);
  return true;
}

/**
 * war-ready <pf:编号> <目标>：玩家势力（由领袖）对目标宣战，跳过成立时长和准备期。准备金照常从金库扣（不够时返回失败）。
 * 返回战争编号。
 */
export async function gmDeclareReady(game: GameServer, from: `pf:${number}`, target: PolityKey): Promise<number | Fail> {
  const id = playerFactionIdOf(from);
  const [pf] = await game.db.query<{ leader_id: number }>(`select leader_id from player_faction where id = $1 and status = 'active'`, [id]);
  if (!pf) throw new Error(`没有正常状态的玩家势力 ${from}`);
  const M = warOf(game);
  await M.ensureLoaded();
  const minAge = game.pack.war.declare.npc.minAgeDays * DAY_MS;
  await game.db.query(`update player_faction set founded_at = least(founded_at, $2) where id = $1`, [id, game.now() - minAge]);
  await nationOf(game).service.reload();
  const r = await M.diplomacy.declareWar(Number(pf.leader_id), target);
  if (isFail(r)) return r;
  await gmWarReady(game, r.warId);
  return r.warId;
}

/** shield-down <星球编号>：行星护盾立即降到 0（发生器还在，10 分钟没受伤后照常回充） */
export async function gmShieldDown(game: GameServer, planetId: number): Promise<boolean> {
  const S = siegeOf(game);
  const d = S.defenseOf(planetId);
  if (!d) return false;
  await S.setDefense(planetId, { ...d.state, shield: 0, lastDamagedAt: game.now() });
  return true;
}

/** supply-set <舰队编号> <补给%>：直接设舰队补给值（按百分比给 0～100，库里存 0～1） */
export async function gmSupplySet(game: GameServer, fleetId: number, supply: number): Promise<void> {
  if (!Number.isFinite(supply) || supply < 0 || supply > 100) throw new Error('补给值要在 0～100 之间');
  await game.db.tx((q) => updateSupplyState(q, fleetId, { supply: supply / 100 }, game.now()));
  void game.events.emit('fleetChanged', { ownerId: 0, fleetId });
}

const USAGE = [
  '  nation-found <角色名>               角色所在军团正在部署的势力核心现在完成，建国随之完成（跳过 72 小时）',
  '  war-ready <战争编号>                跳过准备期，现在开战',
  '  war-ready <pf:编号> <目标势力键>     玩家势力对目标宣战并立即开战（跳过成立时长和准备期；准备金照常扣）',
  '  capture-finish <星球编号> [攻方势力键] 立即完成星球攻占（没有进度时按攻方新建一条）',
  '  shield-down <星球编号>              行星护盾立即降到 0',
  '  supply-set <舰队编号> <补给%>        直接设舰队补给值（0～100）',
  '  notify-test <角色名>                给角色发一条测试通知（站内 + 已配置的外推渠道）',
  '  clock-advance <小时>                按“现在 + 小时”的时钟启动一次，把到期的定时任务全部跑一遍（建筑读条、攻占、补给、战争、维护……）',
];

export const gm: M6GmModule = {
  name: 'M6 战争（跨模块）',
  commands: ['nation-found', 'war-ready', 'capture-finish', 'shield-down', 'supply-set', 'notify-test', 'clock-advance'],
  prefixes: [],
  usage: USAGE,
  async run(cmd, args, ctx) {
    if (!(this.commands as readonly string[]).includes(cmd)) return false;
    const realNow = ctx.now ?? Date.now;
    const hours = cmd === 'clock-advance' ? Number(args[0]) : 0;
    if (cmd === 'clock-advance' && (!Number.isFinite(hours) || hours <= 0)) throw new Error('用法：clock-advance <小时>（正数）');
    const game = ctx.makeGame(hours ? () => realNow() + hours * 3_600_000 : undefined);
    const out = ctx.out;
    await game.start();
    try {
      const int = (v: string | undefined, what: string) => {
        const n = Number(v);
        if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${what}必须是正整数`);
        return n;
      };
      switch (cmd) {
        case 'nation-found': {
          const id = await gmNationFound(game, await ctx.charIdOf(args[0]));
          out(id != null ? `建国完成：玩家势力 pf:${id}` : '部署已结束，但建国没有完成（条件不再满足，见服务器日志）');
          break;
        }
        case 'war-ready': {
          if (isPlayerFactionKey(args[0] ?? '')) {
            const r = await gmDeclareReady(game, args[0] as `pf:${number}`, args[1] as PolityKey);
            out(isFail(r) ? `宣战失败：${r.code} ${JSON.stringify(r.params ?? {})}` : `已宣战并开战：战争 #${r}`);
          } else {
            const ok = await gmWarReady(game, int(args[0], '战争编号'));
            out(ok ? `战争 #${args[0]} 已开战` : '战争不存在或已结束');
          }
          break;
        }
        case 'capture-finish': {
          const ok = await siegeOf(game).finishCapture(int(args[0], '星球编号'), args[1] as PolityKey | undefined);
          out(ok ? `星球 #${args[0]} 攻占完成` : '这颗星球没有进行中的攻占（可以给出攻方势力键新建一条）');
          break;
        }
        case 'shield-down': {
          out((await gmShieldDown(game, int(args[0], '星球编号'))) ? `星球 #${args[0]} 的行星护盾已降到 0` : '这颗星球没有防御开发（没有护盾）');
          break;
        }
        case 'supply-set': {
          await gmSupplySet(game, int(args[0], '舰队编号'), Number(args[1]));
          out(`舰队 #${args[0]} 补给值设为 ${Number(args[1])}%`);
          break;
        }
        case 'notify-test': {
          const r = await notifyOf(game).test(await ctx.charIdOf(args[0]));
          out(isFail(r) ? `发送失败：${r.code}` : `测试通知已发出：${JSON.stringify(r)}`);
          break;
        }
        case 'clock-advance': {
          const ran = await game.scheduler.runDue(game.now());
          out(`按 ${new Date(game.now()).toISOString().slice(0, 16).replace('T', ' ')} UTC 跑了 ${ran.length} 个定时任务：${ran.join('、')}`);
          out('注意：这次结算按推进后的时钟执行；真实时钟追上之前，按时间结算的东西会显示为“已结算到将来”');
          break;
        }
      }
    } finally {
      await nationOf(game).service.idle();
      await game.shutdown();
    }
    return true;
  },
};
