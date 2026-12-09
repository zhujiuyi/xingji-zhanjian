import type { SignalConstants } from '@xj/shared/config/types';
import type { ResourceCatalog } from '@xj/shared/resource/config';
import { resourceTemplateKey } from '@xj/shared/resource/templates';
import type { Queryable } from '../db/db';
import type { RiftGasSeed } from '../worldEvent/rifts';

const AU = 149_597_870_700;

/** 裂隙创建时同事务建立独立气云信号，结点等到定位时生成。 */
export async function seedRiftResourceSignals(
  q: Queryable, resources: ResourceCatalog, scan: SignalConstants, seed: RiftGasSeed, now: number, rng: () => number,
): Promise<number> {
  const { min, max } = resources.gas.riftCloudCount;
  const count = Math.min(max, min + Math.floor(rng() * (max - min + 1)));
  const tier = seed.depth + 2;
  const hiddenness = (scan.hiddennessByTier[tier - 1] ?? scan.hiddennessByTier.at(-1) ?? 5) + scan.riftInnerBonus;
  for (let index = 0; index < count; index++) {
    const offset = index * AU * 0.12;
    await q.query(`insert into signal(system_id,code,kind,tier,band,hiddenness,pos_x,pos_y,pos_z,site_key,expires_at,created_at)
      values($1,$2,'resource',$3,'green',$4,$5,$6,$7,$8,$9,$10)`,
    [seed.systemId, `RFG-${index + 100}`, tier, hiddenness, seed.pos.x + offset, seed.pos.y, seed.pos.z, resourceTemplateKey('gas', tier, true), seed.expiresAt, now]);
  }
  await q.query(`insert into signal(system_id,code,kind,tier,band,hiddenness,pos_x,pos_y,pos_z,site_key,expires_at,created_at)
    values($1,'RFO-100','resource',$2,'green',$3,$4,$5,$6,$7,$8,$9)`,
  [seed.systemId, tier, hiddenness, seed.pos.x, seed.pos.y, seed.pos.z + 0.25 * AU, resourceTemplateKey('ore', tier, true), seed.expiresAt, now]);
  return count + 1;
}
