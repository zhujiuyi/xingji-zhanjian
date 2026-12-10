import {
  defaultInterface,
  RELATION_COLORS,
  validLayout,
  validName,
  validOverview,
  type InterfacePrefs,
  type OverviewDetail,
} from '@xj/shared/settings/interface';
import { localMembers } from '../social/standing';
import { profileRow } from '../profile/repo';
import { nationOf } from '../nation';
import { canSeeEntity } from '../space/entity';
import { isOffensiveEwar } from '@xj/shared/formulas/tacticalSystems';
import { MsgType } from '@xj/shared/protocol/messages';
import { fail } from '@xj/shared/protocol/errors';
import type { GameServer } from '../game';

export function registerInterface(game: GameServer): void {
  game.registerHandler(
    MsgType.InterfaceContext,
    async (s) => {
      const who = await profileRow(game.db, s.characterId);
      const allegiance = who?.loyalty ?? (who?.loyalty_changed_at == null ? who?.origin_faction : null);
      const nation = allegiance ? nationOf(game).service.byKey(allegiance) : null;
      const colors: Record<string, string> = { xuanqiong: '#B23A3A', yaoguang: '#6FB7FF', oseria: '#8E6CFF', nomos: '#DDE3EA' };
      const [r] = await game.db.query<{ value: number }>("select value from server_state where key='server_opened_at'");
      return {
        err: null,
        payload: { openedAt: r?.value ?? null, accent: nation?.settings.accent ?? colors[allegiance ?? ''] ?? '#D4A64A' },
      };
    },
    { readOnly: true },
  );
  game.registerHandler(
    MsgType.OverviewDetails,
    async (s) => {
      const located = s.shipId && game.universe.locate(s.shipId);
      if (!located || s.dockedStationId != null) return { err: null, payload: { rows: [] } };
      const { sys, ship } = located;
      const visible = sys.ships().filter((v) => s.known.has(v.id) && canSeeEntity(v, s.characterId));
      const ids = [...new Set(visible.flatMap((v) => (v.owner != null && v.owner > 0 ? [v.owner] : [])))];
      const sessions = ids.flatMap((id) => {
        const member = game.sessions.get(id);
        return member ? [member] : [];
      });
      const standing = new Map((await localMembers(game, s, sessions)).map((m) => [m.charId, m]));
      const owners = await game.db.query<{ id: number; name: string; ticker: string | null; origin_faction: string }>(
        `select c.id,c.name,c.origin_faction,p.ticker from character c
      left join corp_member m on m.character_id=c.id left join corp p on p.id=m.corp_id where c.id=any($1::bigint[])`,
        [ids],
      );
      const labels = new Map(owners.map((o) => [o.id, o]));
      const rows: OverviewDetail[] = visible.map((v) => {
        const owner = v.owner == null ? null : labels.get(v.owner),
          relation = sys.standingOf(v, s.characterId);
        const lock = v.locks.find((l) => l.targetId === ship.id);
        return {
          id: v.id,
          pilot: v.isPlayerShip ? owner?.name : undefined,
          owner: owner?.ticker ?? owner?.origin_faction ?? v.threat?.npc.group ?? '',
          relation:
            relation === 'self' || relation === 'own'
              ? relation
              : ((v.owner != null ? standing.get(v.owner)?.standing : undefined) ?? relation),
          targeting: !!lock && lock.doneAt > sys.time,
          locked: !!lock && lock.doneAt <= sys.time,
          ewar: v.modules.some(
            (m) =>
              m.active &&
              m.targetId === ship.id &&
              (isOffensiveEwar(m.type.family) || ['webifier', 'warpScrambler', 'warpDisruptor'].includes(m.type.family)),
          ),
        };
      });
      return { err: null, payload: { rows } };
    },
    { readOnly: true },
  );
  game.registerHandler(
    MsgType.InterfaceQuery,
    async (s) => {
      const [row] = await game.db.query<{ preferences: InterfacePrefs }>(
        'select preferences from character_interface where character_id=$1',
        [s.characterId],
      );
      return { err: null, payload: row?.preferences ?? defaultInterface() };
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.SaveInterface, (s, p) =>
    game.db.tx(async (q) => {
      const id = s.characterId;
      await q.query('insert into character_interface values ($1,$2::jsonb) on conflict do nothing', [
        id,
        JSON.stringify(defaultInterface()),
      ]);
      const [r] = await q.query<{ preferences: InterfacePrefs }>(
        'select preferences from character_interface where character_id=$1 for update',
        [id],
      );
      const prefs = r.preferences;
      const bad = { err: fail('INVALID_INPUT') };
      switch (p?.action) {
        case 'rack': {
          const ship = Number(p.ship),
            rack = p.rack as Record<string,unknown>|null;
          const slots = (xs: unknown): xs is number[] =>
            Array.isArray(xs) &&
            xs.length <= 32 &&
            new Set(xs).size === xs.length &&
            xs.every((v) => Number.isInteger(v) && v >= 0 && v < 64);
          if (
            !Number.isSafeInteger(ship) ||
            ship <= 0 ||
            s.shipId !== ship ||
            !rack ||
            !slots(rack.order) ||
            !slots(rack.single) ||
            !Array.isArray(rack.split) ||
            rack.split.length > 32 ||
            !rack.split.every((k: unknown) => typeof k === 'string' && Object.hasOwn(game.pack.modules, k))
          )
            return bad;
          prefs.racks = { ...prefs.racks, [ship]: { order: rack.order, split: rack.split, single: rack.single } };
          break;
        }
        case 'clock':
          if (typeof p.timeZone !== 'string' || p.timeZone.length > 80) return bad;
          try {
            new Intl.DateTimeFormat('zh-CN', { timeZone: p.timeZone });
          } catch {
            return bad;
          }
          prefs.timeZone = p.timeZone;
          break;
        case 'motion':
          if (typeof p.reduced !== 'boolean') return bad;
          prefs.reducedMotion = p.reduced;
          break;
        case 'shake':
          if(typeof p.enabled!=='boolean')return bad;
          prefs.shake=p.enabled;
          break;
        case 'beginner':
          if (typeof p.enabled !== 'boolean') return bad;
          prefs.beginner = p.enabled;
          prefs.hints = p.enabled;
          break;
        case 'hints':
          if (typeof p.enabled !== 'boolean') return bad;
          prefs.hints = p.enabled;
          break;
        case 'seenHint': {
          if (
            typeof p.key !== 'string' ||
            !['undock', 'select', 'lock', 'targeted', 'warp', 'jump', 'scrambled', 'low', 'fleet', 'command', 'strategic'].includes(p.key)
          )
            return bad;
          const seen = prefs.seenHints ?? [];
          if (!seen.includes(p.key)) prefs.seenHints = [...seen, p.key];
          break;
        }
        case 'resetHints':
          prefs.seenHints = [];
          break;
        case 'draft':
          if (!validLayout(p.layout)) return bad;
          prefs.current = p.layout;
          break;
        case 'preset': {
          if (typeof p.id !== 'string' || !/^[\w-]{1,64}$/.test(p.id) || !validName(p.name) || !validLayout(p.layout)) return bad;
          const index = prefs.presets.findIndex((x) => x.id === p.id);
          const preset = { id: p.id, name: p.name.trim(), layout: p.layout };
          if (index >= 0) prefs.presets[index] = preset;
          else if (prefs.presets.length < 10) prefs.presets.push(preset);
          else return bad;
          break;
        }
        case 'apply': {
          const preset = prefs.presets.find((x) => x.id === p.id);
          if (!preset) return bad;
          prefs.active = preset.id;
          prefs.current = preset.layout;
          break;
        }
        case 'delete':
          if (prefs.presets.length <= 1 || !prefs.presets.some((x) => x.id === p.id)) return bad;
          prefs.presets = prefs.presets.filter((x) => x.id !== p.id);
          for (const k of Object.keys(prefs.auto) as (keyof typeof prefs.auto)[]) if (prefs.auto[k] === p.id) delete prefs.auto[k];
          if (prefs.active === p.id) prefs.active = prefs.presets[0].id;
          break;
        case 'display':
          if (
            typeof p.scale !== 'number' ||
            !Number.isInteger(Math.round(p.scale * 10)) ||
            Math.abs(Math.round(p.scale * 10) - p.scale * 10) > 0.0001 ||
            p.scale < 0.8 ||
            p.scale > 1.5 ||
            typeof p.fade !== 'boolean'
          )
            return bad;
          prefs.scale = p.scale;
          prefs.fade = p.fade;
          break;
        case 'auto':
          if (typeof p.scene !== 'string' || !['station', 'space', 'command', 'map'].includes(p.scene)) return bad;
          if (p.id !== null && !prefs.presets.some((x) => x.id === p.id)) return bad;
          if (typeof p.id === 'string') prefs.auto[p.scene as keyof typeof prefs.auto] = p.id;
          else delete prefs.auto[p.scene as keyof typeof prefs.auto];
          break;
        case 'overview':
          if (!validOverview(p.overview)) return bad;
          prefs.overview = p.overview;
          prefs.beginner = false;
          break;
        case 'colors':
          if (
            typeof p.shapes !== 'boolean' ||
            !p.colors ||
            typeof p.colors !== 'object' ||
            Array.isArray(p.colors) ||
            !Object.entries(p.colors).every(
              ([k, v]) => Object.hasOwn(RELATION_COLORS, k) && typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v),
            )
          )
            return bad;
          prefs.shapes = p.shapes;
          prefs.colors = p.colors as Record<string, string>;
          break;
        default:
          return bad;
      }
      await q.query('update character_interface set preferences=$2::jsonb where character_id=$1', [id, JSON.stringify(prefs)]);
      return { err: null, payload: prefs };
    }),
  );
}
