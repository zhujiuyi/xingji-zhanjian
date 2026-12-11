import type { CrewGrade, ConfigPack } from '../config/types';
import { mulberry32 } from '../world/systemLayout';

/** 各船员等级对应的参战秒数，精英等级由势力编制提供。 */
export const CREW_SERVICE: Record<CrewGrade, number> = { recruit: 0, regular: 120, veteran: 900, elite: 3600 };
export const CREW_LEVEL: Record<CrewGrade, number> = { recruit: 2, regular: 3, veteran: 4, elite: 5 };
export const CREW_OFFENSE: Record<CrewGrade, number> = { recruit: 0.96, regular: 1, veteran: 1.06, elite: 1.12 };

const CREW_RANGE_ERROR: Record<CrewGrade, number> = { recruit: 0.2, regular: 0.1, veteran: 0.05, elite: 0 };

export interface BattlePilotKey { battleId: number; squadId: number }

/**
 * 驾驶员单场发挥的波动半宽：本场舰载武器伤害在 [1 − w, 1 + w] 内取三角分布。
 * 让同造价对局保留胜负悬念（克制目标 60%～65%），老练船员更稳定。
 */
export const CREW_PERFORMANCE: Record<CrewGrade, number> = { recruit: 0.25, regular: 0.2, veteran: 0.15, elite: 0.1 };

/** 驾驶员单场发挥系数：同一场战斗、中队和舰槽在实时与数值结算中取同一值；不在正式战斗中时为 1。 */
export function pilotPerformance(grade: string, key?: BattlePilotKey, slot = 0): number {
  if (!key) return 1;
  const width = CREW_PERFORMANCE[grade as CrewGrade] ?? CREW_PERFORMANCE.regular;
  let seed = 0x9e3779b9;
  for (const char of key.battleId + ':' + key.squadId + ':' + slot + ':perf') seed = Math.imul(seed ^ char.charCodeAt(0), 0x01000193);
  const rand = mulberry32(seed);
  return 1 + width * (rand() + rand() - 1);
}

export function samplePilotRangeError(rand: () => number, grade: string, key?: BattlePilotKey, slot = 0): number {
  // 保留新驾驶员使用的原随机流位置，让开火与其他行为继续使用各自原有的随机次序。
  const sampled = rand();
  const range = CREW_RANGE_ERROR[grade as CrewGrade] ?? CREW_RANGE_ERROR.regular;
  if (!key) return (2 * sampled - 1) * range;
  let seed = 0x811c9dc5;
  for (const char of key.battleId + ':' + key.squadId + ':' + slot) seed = Math.imul(seed ^ char.charCodeAt(0), 0x01000193);
  return (2 * mulberry32(seed)() - 1) * range;
}

export function crewGradeOf(seconds: number): CrewGrade {
  if (seconds >= CREW_SERVICE.elite) return 'elite';
  if (seconds >= CREW_SERVICE.veteran) return 'veteran';
  return seconds >= CREW_SERVICE.regular ? 'regular' : 'recruit';
}

export function trainedCrew(seconds: number, elapsed: number): number {
  // 常规参战晋升以老兵为上限，已有精英保留等级。
  return seconds >= CREW_SERVICE.veteran ? seconds : Math.min(CREW_SERVICE.veteran, seconds + Math.max(0, elapsed));
}

export function crewRoster(saved: readonly number[] | null | undefined, count: number, legacy: CrewGrade): number[] {
  return Array.from({ length: count }, (_, i) => saved?.[i] ?? CREW_SERVICE[legacy]);
}

export function crewGradeCounts(roster: Iterable<number>): Partial<Record<CrewGrade, number>> {
  const counts: Partial<Record<CrewGrade, number>> = {};
  for (const seconds of roster) {
    const grade = crewGradeOf(seconds);
    counts[grade] = (counts[grade] ?? 0) + 1;
  }
  return counts;
}

/** 沿用原势力、路线、尺寸和槽位，装载前仍需做整套装配校验。 */
export function crewModules(pack: ConfigPack, modules: readonly string[], grade: CrewGrade): string[] {
  if (grade === 'recruit' || grade === 'regular') return [...modules];
  let upgraded = 0;
  const limit = grade === 'elite' ? 4 : 2;
  return modules.map((key) => {
    const base = pack.modules[key];
    const improved = pack.modules[key + '_imp'];
    if (
      upgraded >= limit ||
      !base ||
      !improved ||
      improved.family !== base.family ||
      improved.size !== base.size ||
      improved.slotType !== base.slotType ||
      improved.route !== base.route ||
      improved.faction !== base.faction
    )
      return key;
    upgraded++;
    return improved.key;
  });
}
