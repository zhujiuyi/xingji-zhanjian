import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { isPlayerFactionKey } from '@xj/shared/nation/types';
import type { GameServer } from '../game';
import type { M6GmModule } from '../tools/gmM6';
import { warOf } from './index';
import * as W from './warStateRepo';

/**
 * 外交与战争模块的 GM 子命令（任务 9；征召的命令由任务 19 追加）。认领前缀 war-、peace-、amnesty-、corpwar-、conscript-，由 tools/gmM6.ts 分派；
 * 任务 12 的跨模块命令（war-ready 等）在 tools/gmWar.ts 里精确认领，这里不要重复定义同名命令。
 */
const USAGE = [
  '  war-list                         列出进行中的战争（双方、状态、分数、厌战度）',
  '  war-score <战争编号> <a|b> <分数>   给一方直接加战争分数（原因 gm）',
  '  war-weariness <战争编号> <变化量>   NPC 一方厌战度增减（0～100 截断）',
  '  war-end <战争编号>                 以 GM 方式结束战争（关系恢复中立）',
  '  war-scan                         立即执行一次战争扫描（准备期、到期、停战期、厌战度）',
  '  amnesty-offer <NPC势力> <pf:编号>  NPC 立即提出招安（跳过条件）',
];

export const gm: M6GmModule = {
  name: '外交与战争',
  commands: [],
  prefixes: ['war-', 'peace-', 'amnesty-', 'corpwar-', 'conscript-'],
  usage: USAGE,
  async run(cmd, args, ctx) {
    const known = ['war-list', 'war-score', 'war-weariness', 'war-end', 'war-scan', 'amnesty-offer'];
    if (!known.includes(cmd)) return false;
    const game: GameServer = ctx.makeGame();
    const out = ctx.out;
    try {
      const M = warOf(game);
      await M.ensureLoaded();
      switch (cmd) {
        case 'war-list': {
          const rows = await W.openWars(game.db);
          if (!rows.length) out('没有进行中的战争');
          for (const w of rows)
            out(`#${w.id} [${w.kind}] ${w.side_a} vs ${w.side_b}  ${w.status}  分数 ${Number(w.score_a)} : ${Number(w.score_b)}${w.weariness != null ? `  厌战度 ${Math.round(Number(w.weariness))}` : ''}`);
          break;
        }
        case 'war-score': {
          const side = args[1] === 'b' ? 'b' : 'a';
          const ok = await M.recordScore(Number(args[0]), side, 'gm', Number(args[2] ?? 0));
          out(ok ? `战争 #${args[0]} ${side} 方 +${Number(args[2] ?? 0)} 分` : '战争不存在或已结束');
          break;
        }
        case 'war-weariness': {
          const id = Number(args[0]);
          const delta = Number(args[1] ?? 0);
          await M.diplomacy.sys(async (q, fx, now) => {
            const w = await W.warById(q, id, true);
            if (!w || w.kind !== 'npc' || w.status !== 'active') return out('不是进行中的 NPC 战争');
            const nw = await M.state.addWeariness(q, fx, w, delta, 'gm', now);
            out(`战争 #${id} 厌战度 → ${Math.round(Number(nw.weariness) * 10) / 10}`);
          });
          break;
        }
        case 'war-end': {
          const id = Number(args[0]);
          const ok = await M.diplomacy.sys((q, fx, now) => M.state.endWar(q, fx, id, 'gm', now, { state: 'neutral' }));
          out(ok ? `战争 #${id} 已结束` : '战争不存在或已结束');
          break;
        }
        case 'war-scan': {
          await M.scan();
          out('战争扫描完成');
          break;
        }
        case 'amnesty-offer': {
          const npc = args[0] as FactionKey;
          const pf = args[1] ?? '';
          if (!FACTIONS.includes(npc) || !isPlayerFactionKey(pf)) {
            out('用法：amnesty-offer <NPC势力> <pf:编号>');
            break;
          }
          const id = await M.offerAmnesty(npc, pf, { force: true });
          out(id ? `已提出招安，协议 #${id}` : '玩家势力不存在或已解散');
          break;
        }
      }
      await M.idle();
    } finally {
      await game.shutdown();
    }
    return true;
  },
};
