import type { ActiveBooster, BoosterKind } from '@xj/shared/skills/boosters';
import { boosterMultiplier } from '@xj/shared/skills/boosters';
import { MsgType } from '@xj/shared/protocol/messages';
import { fail } from '@xj/shared/protocol/errors';
import { whereIs } from '../asset/assetService';
import { lockItems } from '../db/repos/itemRepo';
import type { GameServer, Reply } from '../game';
import { skillLevelsOf } from './skillsRepo';

type Row = { character_id: number; kind: BoosterKind; expires_at: number; penalty: BoosterKind | null };
const view = (r: Row): ActiveBooster => ({ kind: r.kind, expiresAt: Number(r.expires_at), penalty: r.penalty });
const cache = new WeakMap<GameServer, Map<number, ActiveBooster[]>>();
export function forgetBoosters(game: GameServer, charId: number): void {
  cache.get(game)?.delete(charId);
}

export function registerBoosters(game: GameServer): void {
  const active = new Map<number, ActiveBooster[]>();
  const cfg = game.pack.boosters;
  cache.set(game, active);
  const current = (id: number) => (active.get(id) ?? []).filter((b) => b.expiresAt > game.now());
  game.universe.boosterFactor = (id, stat) => boosterMultiplier(cfg, active.get(id) ?? [], stat, game.now());
  game.onBoot('身体强化剂', async () => {
    await game.db.query('delete from character_booster where expires_at<=$1', [game.now()]);
    const rows = await game.db.query<Row>('select * from character_booster');
    for (const row of rows) active.set(row.character_id, [...(active.get(row.character_id) ?? []), view(row)]);
  });
  game.registerHandler(MsgType.BoosterQuery, async (s) => ({ err: null, payload: { active: current(s.characterId) } }), { readOnly: true });
  game.registerHandler(MsgType.BoosterUse, async (s, p): Promise<Reply> => {
    if (!p || !Number.isSafeInteger(p.itemId) || typeof p.kind !== 'string' || !Object.hasOwn(cfg.types, p.kind))
      return { err: fail('INVALID_INPUT') };
    const charId = s.characterId;
    const kind = p.kind as BoosterKind;
    return game.assets.queue.run(charId, async () => {
      const result = await game.db.tx(async (q) => {
        const now = game.now();
        await q.query('select id from character where id=$1 for update', [charId]);
        const here = await whereIs(q, charId);
        const [item] = await lockItems(q, [Number(p.itemId)]);
        if (
          !item ||
          item.owner_type !== 'character' ||
          item.owner_id !== charId ||
          item.type_key !== 'attribute_booster' ||
          !(
            (item.location_type === 'cargo' && here.ship?.id === item.location_id) ||
            (item.location_type === 'hangar' && here.docked === item.location_id)
          )
        )
          return fail('NO_PERMISSION');
        await q.query('delete from character_booster where character_id=$1 and expires_at<=$2', [charId, now]);
        const rows = await q.query<Row>('select * from character_booster where character_id=$1', [charId]);
        if (rows.length >= cfg.maxActive || rows.some((r) => r.kind === kind)) return fail('INVALID_INPUT', { reason: 'boosterActive' });
        const level = (await skillLevelsOf(q, charId)).booster_tolerance ?? 0;
        const perLevel = game.pack.skills.booster_tolerance.effects.find((e) => e.stat === 'booster.sideEffect')?.value ?? 0;
        const alternatives = (Object.keys(cfg.types) as BoosterKind[]).filter((key) => key !== kind);
        const penalty =
          game.universe.rng() < cfg.sideChance * Math.max(0, 1 + (level * perLevel) / 100)
            ? alternatives[Math.floor(game.universe.rng() * alternatives.length)]
            : null;
        const [added] = await q.query<Row>('insert into character_booster values ($1,$2,$3,$4) returning *', [
          charId,
          kind,
          now + cfg.durationS * 1000,
          penalty,
        ]);
        await game.assets.takeFrom(q, item, 1, 'BOOSTER', null);
        return [...rows, added].map(view);
      });
      if (!Array.isArray(result)) return { err: result };
      active.set(charId, result);
      game.push(charId, ['inventory', 'skills']);
      return { err: null, payload: { active: result } };
    });
  });
}
