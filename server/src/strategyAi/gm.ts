import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { M6GmModule } from '../tools/gmM6';
import { logsOf, stateOf, updateState } from './aiRepo';
import { strategyAiOf } from './index';

/**
 * 战略 AI 模块的 GM 子命令（任务 18）。认领前缀 ai-，由 tools/gmM6.ts 分派。
 */
const USAGE = [
  '  ai-report [势力]                 各势力的国力、战争储备、首都、全面战争、最近的 AI 日志（给势力只看它）',
  '  ai-pause <势力> / ai-resume <势力>  暂停 / 恢复某势力的战略 AI',
  '  ai-round <势力>                  立即跑一轮战略（忽略 10 分钟节奏）',
];

export const gm: M6GmModule = {
  name: '战略 AI',
  commands: [],
  prefixes: ['ai-'],
  usage: USAGE,
  async run(cmd, args, ctx) {
    if (!['ai-report', 'ai-pause', 'ai-resume', 'ai-round'].includes(cmd)) return false;
    const game = ctx.makeGame();
    await game.start();
    try {
      const S = strategyAiOf(game).service;
      await S.ensureStates();
      const pick = (v: string | undefined): FactionKey => {
        const f = FACTIONS.find((x) => x === v || FACTION_NAME[x] === v);
        if (!f) throw new Error(`势力写 ${FACTIONS.join(' / ')} 或中文名`);
        return f;
      };
      if (cmd === 'ai-report') {
        for (const f of args[0] ? [pick(args[0])] : FACTIONS) {
          const st = (await stateOf(game.db, f))!;
          ctx.out(
            `${FACTION_NAME[f]}：国力 ${Math.round(st.power)}，战争储备 ${st.war_reserve}，物资 ${st.depot_value}，首都 ${st.capital_system_id != null ? game.map.systems[st.capital_system_id]?.name : '—'}` +
              `${st.full_war_since ? '，全面战争中' : ''}${st.fallen_at ? '，已亡国' : ''}${st.ai_paused ? '，AI 已暂停' : ''}`,
          );
          for (const l of await logsOf(game.db, f, { limit: 8 })) ctx.out(`  ${new Date(l.at).toISOString().slice(0, 16).replace('T', ' ')} [${l.kind}] ${l.text}`);
        }
      } else if (cmd === 'ai-round') {
        const done = await S.runRound(pick(args[0]));
        ctx.out(`执行了 ${done.length} 个行动：${done.map((d) => d.action).join('、') || '无'}`);
      } else {
        const f = pick(args[0]);
        await game.db.tx((q) => updateState(q, f, { ai_paused: cmd === 'ai-pause' }, game.now()));
        ctx.out(`${FACTION_NAME[f]}的战略 AI 已${cmd === 'ai-pause' ? '暂停' : '恢复'}`);
      }
    } finally {
      await game.shutdown();
    }
    return true;
  },
};
