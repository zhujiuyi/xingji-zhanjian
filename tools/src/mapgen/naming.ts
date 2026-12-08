import { pinyin } from 'pinyin-pro';
import type { FactionKey } from '@xj/shared/config/types';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { MapGenParams, PlanetStyle, TemplateRole } from './params';
import { hash32, pick, shuffle, type Rng } from './rng';
import type { Topology } from './connect';

/** 名称是否含禁用字。 */
export function hasForbidden(name: string, forbidden: readonly string[]): boolean {
  return forbidden.some((w) => name.includes(w));
}

/** 拼音首字母：汉字取首字母，ASCII 字母数字转小写原样保留，其他符号（希腊字母、标点）省略。 */
export function pinyinInitials(name: string): string {
  let out = '';
  for (const ch of name) {
    if (/[一-鿿]/.test(ch)) out += (pinyin(ch, { pattern: 'first', toneType: 'none' }) as string).toLowerCase();
    else if (/[A-Za-z0-9]/.test(ch)) out += ch.toLowerCase();
  }
  return out;
}

export interface SystemNaming {
  name: string;
  /** 星球编号前缀（code 风格用） */
  code: string;
  style: PlanetStyle;
}

export interface QuadrantNames {
  regions: Partial<Record<TemplateRole, string>>;
  systems: Map<number, SystemNaming>;
}

const FIEF_ROLES: TemplateRole[] = ['heartland', 'cwBorder', 'ccwBorder', 'frontier'];
const WILD_ROLES = ['nearA', 'nearB', 'deepA', 'deepB'] as const;

/** 按坐标散列出 01～99 的编号；已用或（noAdjacent 时）与已用相邻就往后跳。 */
function hashedNumber(pos: Vec3, salt: number, used: Set<number>, noAdjacent: boolean): number {
  let n = (hash32(Math.round(pos.x * 1000) * 7919 + Math.round(pos.y * 1000) * 104729 + salt) % 99) + 1;
  const bad = (k: number): boolean => used.has(k) || (noAdjacent && (used.has(k - 1) || used.has(k + 1)));
  for (let i = 0; i < 99 && bad(n); i++) n = (n + 36) % 99 + 1;
  if (bad(n)) for (n = 1; n <= 99 && used.has(n); n++);
  used.add(n);
  return n;
}
const two = (n: number): string => String(n).padStart(2, '0');

/**
 * 命名器（6.5）：按象限给星域、星系起名；所有名字登记在 used 里保证全局唯一。
 * 手工名（overrides.yaml）先登记，程序生成的名字遇到重名或禁用字就重抽。
 */
export class Namer {
  readonly used = new Set<string>();
  private folk: string[];
  private folkNext = 0;

  constructor(
    private readonly params: MapGenParams,
    private readonly topo: Topology,
    rng: Rng,
  ) {
    const o = params.overrides;
    for (const f of ['xuanqiong', 'yaoguang', 'nomos', 'oseria'] as const) {
      const fo = o[f];
      for (const n of [fo.coreRegion, fo.capital, fo.newbie, ...(fo.landmarks ?? [])]) this.used.add(n);
    }
    for (const n of [o.wanxiang.region, o.wanxiang.hub, ...o.wanxiang.outposts]) this.used.add(n);
    for (const n of params.names.reserved) this.used.add(n);
    this.folk = shuffle(rng, params.names.wild.folkNames);
  }

  private ok(name: string): boolean {
    return name.length > 0 && !this.used.has(name) && !hasForbidden(name, this.params.names.forbidden);
  }

  private claim(gen: () => string, what: string): string {
    for (let i = 0; i < 2000; i++) {
      const n = gen();
      if (this.ok(n)) {
        this.used.add(n);
        return n;
      }
    }
    throw new Error(`起名失败：${what}`);
  }

  /** 势力象限：核心星域和 4 个封地星域。relicIdx = 核心星域里有遗迹星球的星系。 */
  faction(faction: FactionKey, rng: Rng, relicIdx: number): QuadrantNames {
    const P = this.params.names;
    const fo = this.params.overrides[faction];
    const { nodes, capital, newbie, regionCapital } = this.topo;
    const regions: Partial<Record<TemplateRole, string>> = { core: fo.coreRegion };
    const systems = new Map<number, SystemNaming>();
    const coreOthers = nodes.filter((n) => n.role === 'core' && n.idx !== capital && n.idx !== newbie).map((n) => n.idx);
    const landmarks = new Map<number, string>();
    (fo.landmarks ?? []).forEach((name, i) => {
      if (coreOthers[i] !== undefined) landmarks.set(coreOthers[i], name);
    });
    const members = nodes.filter((n) => n.role === 'core' || FIEF_ROLES.includes(n.role as TemplateRole));

    if (faction === 'xuanqiong' || faction === 'yaoguang') {
      const pool = P[faction];
      const words = shuffle(rng, pool.regionWords);
      FIEF_ROLES.forEach((role, i) => {
        regions[role] = this.claim(() => `${words[i]}${pool.regionSuffix}`, `${faction} 星域`);
      });
      for (const n of members) {
        let name: string;
        if (n.idx === capital) name = fo.capital;
        else if (n.idx === newbie) name = fo.newbie;
        else if (landmarks.has(n.idx)) name = landmarks.get(n.idx)!;
        else
          name = this.claim(() => {
            const h = pick(rng, pool.head);
            const t = pick(rng, pool.tail);
            return h === t ? '' : h + t;
          }, `${faction} 星系`);
        systems.set(n.idx, { name, code: name, style: pool.planetStyle });
      }
    } else if (faction === 'oseria') {
      const pool = P.oseria;
      const all = [...pool.head, ...pool.cont];
      const word = (count: number, rest: string[]): string => {
        const chars = [pick(rng, pool.head)];
        while (chars.length < count) {
          const c = pick(rng, rest);
          if (!chars.includes(c)) chars.push(c);
        }
        return chars.join('');
      };
      for (const role of FIEF_ROLES) {
        regions[role] = this.claim(() => word(rng() < 0.5 ? 3 : 4, all) + pool.regionSuffix, 'oseria 星域');
      }
      for (const n of members) {
        let name: string;
        if (n.idx === capital) name = fo.capital;
        else if (n.idx === newbie) name = fo.newbie;
        else if (landmarks.has(n.idx)) name = landmarks.get(n.idx)!;
        else name = this.claim(() => word(rng() < pool.threeSyllableRate ? 3 : 2, pool.cont), 'oseria 星系');
        systems.set(n.idx, { name, code: name, style: pool.planetStyle });
      }
    } else {
      const pool = P.nomos;
      const letters = shuffle(rng, pool.letters);
      const letterOf: Partial<Record<TemplateRole, string>> = { core: pool.coreLetter };
      FIEF_ROLES.forEach((role, i) => {
        letterOf[role] = letters[i];
        regions[role] = this.claim(() => `${letters[i]}${pool.regionSuffix}`, 'nomos 星域');
      });
      const usedNums = new Map<TemplateRole, Set<number>>();
      for (const n of members) {
        const role = n.role as TemplateRole;
        if (n.idx === capital || n.idx === newbie || landmarks.has(n.idx)) {
          const name = n.idx === capital ? fo.capital : n.idx === newbie ? fo.newbie : landmarks.get(n.idx)!;
          systems.set(n.idx, { name, code: name.split(' ')[0], style: pool.planetStyle });
          continue;
        }
        if (!usedNums.has(role)) usedNums.set(role, new Set());
        const code = `${letterOf[role]}-${two(hashedNumber(n.pos, 0, usedNums.get(role)!, true))}`;
        let name = code;
        if (role !== 'core' && regionCapital[role] === n.idx) name += ` ${pool.capitalSuffix}`;
        if (n.idx === relicIdx) name += ` ${pool.relicSuffix}`;
        this.claim(() => name, 'nomos 星系');
        systems.set(n.idx, { name, code, style: pool.planetStyle });
      }
    }
    return { regions, systems };
  }

  /** 无主区扇区 q：八卦字 + 序号 + 荒域；星系 = 八卦字-编号「俗名」。 */
  wild(q: number): QuadrantNames {
    const P = this.params.names.wild;
    const bagua = P.bagua[q];
    const regions: Partial<Record<TemplateRole, string>> = {};
    for (const role of WILD_ROLES) regions[role] = this.claim(() => `${bagua}${P.regionNumbers[role]}${P.regionSuffix}`, '荒域');
    const systems = new Map<number, SystemNaming>();
    const usedNums = new Set<number>();
    for (const n of this.topo.nodes) {
      if (!(WILD_ROLES as readonly string[]).includes(n.role)) continue;
      const code = `${bagua}-${two(hashedNumber(n.pos, 1 + q, usedNums, false))}`;
      const name = this.claim(() => {
        const folk = this.folk[this.folkNext++];
        if (!folk) throw new Error('俗名池用完了');
        return `${code}「${folk}」`;
      }, '无主星系');
      systems.set(n.idx, { name, code, style: P.planetStyle });
    }
    return { regions, systems };
  }

  /** 登记一个已定的名字（星球、卫星、空间站、小行星带），重名时报错。 */
  register(name: string): string {
    if (this.used.has(name)) throw new Error(`名称重复：${name}`);
    this.used.add(name);
    return name;
  }

  planetName(sys: SystemNaming, k: number): string {
    const P = this.params.names;
    if (sys.style === 'hanzi') return `${sys.name}·${P.numerals[k] ?? k + 1}`;
    if (sys.style === 'arabic') return `${sys.name}·${k + 1}`;
    return `${sys.code}.${k + 1}`;
  }

  moonName(style: PlanetStyle, planet: string, m: number): string {
    if (style === 'hanzi') return `${planet}${this.params.names.stems[m]}`;
    if (style === 'arabic') return `${planet}${'abcdefgh'[m]}`;
    return `${planet}.${m + 1}`;
  }
}
