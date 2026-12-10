import type { ConfigPack, FactionKey } from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import { isPortraitKey } from '@xj/shared/appearance/types';
import type { Fail } from '@xj/shared/protocol/errors';
import type { Db } from '../db/db';
import type { CharacterRow } from '../db/rows';
import { createItem } from '../db/repos/itemRepo';
import { createFittedShip } from '../db/repos/shipRepo';
import { ensureWallet } from '../db/repos/walletRepo';

export type BackgroundKey = 'military' | 'artisan' | 'wanderer';
export const BACKGROUNDS: BackgroundKey[] = ['military', 'artisan', 'wanderer'];

/** 背景显示名（《成长、探索与 PvE 设计》6.1 表）。 */
export const BACKGROUND_NAME: Record<FactionKey, Record<BackgroundKey, string>> = {
  xuanqiong: { military: '军校候补生', artisan: '工坊学徒', wanderer: '边民' },
  yaoguang: { military: '学院卫队', artisan: '工程学徒', wanderer: '游学者' },
  oseria: { military: '护巢者', artisan: '培育者', wanderer: '漂泊孢' },
  nomos: { military: '防卫执行体', artisan: '维护单元', wanderer: '巡检单元' },
};

/** 新角色额外发放的采矿舰和采矿器（M2 已拍板的问题 3：绑定的打包掘蚁 1 艘 + 采矿器 2 个）。 */
export const STARTER_MINING_SHIP = 'mining_ant';
export const STARTER_MINER = 'miner_std';
export const STARTER_MINER_COUNT = 2;

/** 出生地：出身势力新手星系的第一座空间站（由星图提供）。 */
export type SpawnLocator = (faction: FactionKey) => { systemId: number; stationId: number };

/** 角色名：2～12 个字，中文、英文字母、数字（《系统流程补遗》1.5）。 */
export function validCharacterName(name: unknown): name is string {
  return typeof name === 'string' && /^[\p{Script=Han}A-Za-z0-9]{2,12}$/u.test(name);
}

export class CharacterService {
  /** 出生送绑定掘蚁 + 采矿器（M2 拍板 3）；M4 拍板 5 改为教程第 12 步的奖励，默认不送（测试辅助按需打开或自己发） */
  starterMiner = false;

  constructor(
    private readonly db: Db,
    private readonly pack: ConfigPack,
    private readonly spawn: SpawnLocator,
    /** 不能使用的名字：星图名称、配置里的中文名（NPC 名称覆盖表） */
    private readonly reserved: Set<string>,
    /** 经济时钟（物品流水时间）；GameServer 传 () => game.now()，默认真实时间 */
    private readonly clock: () => number = Date.now,
  ) {}

  async byAccount(accountId: number): Promise<CharacterRow | null> {
    const [r] = await this.db.query<CharacterRow>(`select * from character where account_id = $1`, [accountId]);
    return r ?? null;
  }

  async byName(name: string): Promise<CharacterRow | null> {
    const [r] = await this.db.query<CharacterRow>(`select * from character where name = $1`, [name]);
    return r ?? null;
  }
  nameAllowed(name:string):boolean {
    return validCharacterName(name)&&!this.reserved.has(name);
  }

  /**
   * 建角色（一个事务）：角色行、钱包（0）、绑定的「启程」（外观 = 出身势力、已装配）停在出身势力新手星系空间站，
   * 克隆基地 = 该站（《成长、探索与 PvE 设计》6.1 第 4 步）。
   * M2：同一事务里在该站机库放 1 艘绑定的打包掘蚁和 2 个采矿器（物品流水 CREATE）。
   */
  async create(
    accountId: number,
    input: { name: string; faction: FactionKey; background: BackgroundKey; portrait?: unknown },
  ): Promise<Fail | CharacterRow> {
    const name = String(input.name ?? '').trim();
    if (!validCharacterName(name)) return { code: 'INVALID_INPUT', params: { field: 'name' } };
    if (this.reserved.has(name)) return { code: 'ALREADY_TAKEN', params: { field: 'name' } };
    if (!FACTIONS.includes(input.faction)) return { code: 'INVALID_INPUT', params: { field: 'faction' } };
    if (!BACKGROUNDS.includes(input.background)) return { code: 'INVALID_INPUT', params: { field: 'background' } };
    const portrait = input.portrait;
    if (portrait !== undefined && !isPortraitKey(portrait)) return { code: 'INVALID_INPUT', params: { field: 'portrait' } };
    const where = this.spawn(input.faction);
    try {
      return await this.db.tx(async (q) => {
        const [has] = await q.query(`select 1 from character where account_id = $1`, [accountId]);
        if (has) throw new CharError({ code: 'ALREADY_TAKEN', params: { field: 'account' } });
        const [dup] = await q.query(`select 1 from character where name = $1`, [name]);
        if (dup) throw new CharError({ code: 'ALREADY_TAKEN', params: { field: 'name' } });
        const now = this.clock();
        const [c] = await q.query<CharacterRow>(
          `insert into character (account_id, name, origin_faction, background, clone_base_station_id, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $6) returning *`,
          [accountId, name, input.faction, input.background, where.stationId, now],
        );
        if (portrait !== undefined) await q.query(`update character set portrait=$2 where id=$1`, [c.id, portrait]);
        await ensureWallet(q, 'character', c.id);
        await createFittedShip(q, this.pack, {
          typeKey: 'qicheng',
          skin: input.faction,
          ownerId: c.id,
          pilotId: c.id,
          systemId: where.systemId,
          stationId: where.stationId,
          fittingKey: 'fit_qicheng',
          code: 'NEW_CHAR',
          at: this.clock(),
        });
        if (this.starterMiner && this.pack.ships[STARTER_MINING_SHIP] && this.pack.items[STARTER_MINING_SHIP]) {
          const hangar = { ownerId: c.id, locationType: 'hangar' as const, locationId: where.stationId };
          await createItem(q, { ...hangar, typeKey: STARTER_MINING_SHIP, quantity: 1, packaged: true, bound: true }, 'CREATE', this.clock());
          if (this.pack.modules[STARTER_MINER]) {
            await createItem(q, { ...hangar, typeKey: STARTER_MINER, quantity: STARTER_MINER_COUNT }, 'CREATE', this.clock());
          }
        }
        await q.query(`update character set last_free_ship_at = $2 where id = $1`, [c.id, now]);
        return { ...c, portrait: portrait ?? c.portrait, last_free_ship_at: now };
      });
    } catch (e) {
      if (e instanceof CharError) return e.fail;
      throw e;
    }
  }
}

class CharError extends Error {
  constructor(readonly fail: Fail) {
    super(fail.code);
  }
}
