import type { CrewGrade, ConfigPack } from '../config/types';

/** 各船员等级对应的参战秒数，精英等级由势力编制提供。 */
export const CREW_SERVICE: Record<CrewGrade, number> = { recruit: 0, regular: 120, veteran: 900, elite: 3600 };
export const CREW_LEVEL: Record<CrewGrade, number> = { recruit: 2, regular: 3, veteran: 4, elite: 5 };
export const CREW_OFFENSE: Record<CrewGrade, number> = { recruit: 0.96, regular: 1, veteran: 1.06, elite: 1.12 };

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
