import { gm as nationGm } from '../nation/gm';
import { gm as warGm } from '../war/gm';
import { gm as siegeGm } from '../siege/gm';
import { gm as notifyGm } from '../notify/gm';
import { gm as npcArmyGm } from '../npcArmy/gm';
import { gm as npcEconomyGm } from '../npcEconomy/gm';
import { gm as strategyAiGm } from '../strategyAi/gm';
import { gm as warToolsGm } from './gmWar';
import type { TerritoryGmCtx } from './gmTerritory';

/**
 * M6 GM 命令的分派（M6 任务 1 留好；gm.ts 在已有命令都不匹配时交给这里）。
 *
 * 每个模块在自己目录的 `gm.ts` 导出一个 `gm: M6GmModule`，声明认领的命令前缀（如 `nation-`）或精确命令名；
 * 任务 12 的跨模块命令（nation-found、war-ready、capture-finish、shield-down、supply-set、notify-test、clock-advance）写在
 * `tools/gmWar.ts` 的 commands 里。分派规则：先找精确命令名，再找最长匹配的前缀；同一命令名、同一前缀不能被两个模块认领（骨架测试检查）。
 * 新模块要加进 M6_GM_MODULES（主会话处理）。
 */

/** 执行环境：与 M5 领地命令相同（不开网络的 GameServer 工厂、角色名解析、输出）。都不能在事务里调用 */
export type M6GmCtx = TerritoryGmCtx;

export interface M6GmModule {
  /** 分组名（用法说明的标题） */
  name: string;
  /** 精确认领的命令名（优先于前缀） */
  commands: readonly string[];
  /** 按前缀认领的命令（以 `-` 结尾，如 `nation-`） */
  prefixes: readonly string[];
  /** 用法说明（每行一条，格式同 TERRITORY_GM_USAGE） */
  usage: readonly string[];
  /** 执行一条命令；不是本模块的命令返回 false。用完的 GameServer 由模块自己停掉 */
  run(cmd: string, args: string[], ctx: M6GmCtx): Promise<boolean>;
}

/** 全部 M6 GM 模块（顺序 = 用法说明的顺序） */
export const M6_GM_MODULES: readonly M6GmModule[] = [warToolsGm, nationGm, warGm, siegeGm, notifyGm, npcArmyGm, npcEconomyGm, strategyAiGm];

/** 命令归哪个模块：先精确命令名，再最长前缀；都不匹配返回 null */
export function m6GmModuleOf(cmd: string | undefined, modules: readonly M6GmModule[] = M6_GM_MODULES): M6GmModule | null {
  if (!cmd) return null;
  const exact = modules.find((m) => m.commands.includes(cmd));
  if (exact) return exact;
  let best: { m: M6GmModule; len: number } | null = null;
  for (const m of modules) {
    for (const p of m.prefixes) if (cmd.startsWith(p) && (!best || p.length > best.len)) best = { m, len: p.length };
  }
  return best?.m ?? null;
}

/** 执行一条 M6 GM 命令；不是 M6 命令（或模块还没实现）返回 false */
export async function runM6Gm(cmd: string | undefined, args: string[], ctx: M6GmCtx, modules: readonly M6GmModule[] = M6_GM_MODULES): Promise<boolean> {
  const m = m6GmModuleOf(cmd, modules);
  if (!m || !cmd) return false;
  return m.run(cmd, args, ctx);
}

/** 用法说明（各模块非空的部分） */
export function m6GmUsage(modules: readonly M6GmModule[] = M6_GM_MODULES): string[] {
  return modules.filter((m) => m.usage.length).flatMap((m) => [`${m.name}：`, ...m.usage]);
}
