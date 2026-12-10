import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadStarMap } from '@xj/shared/world/starMap';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { aggregateTrades, dayRows } from '../market/historyRepo';
import { DAY_MS, dayOf } from '../util/scheduler';
import { profileRow } from '../profile/repo';
import { json } from './api';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const delay = 3_600_000;
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export function registerPublicData(game: GameServer): void {
  game.registerHandler(
    MsgType.PublicDataSettings,
    async (s) => {
      const [key] = await game.db.query<{ created_at: number }>('select created_at from public_api_key where character_id=$1', [
        s.characterId,
      ]);
      const losses = await game.db.query(
        `select l.ship_id as id,l.type_key as type,l.destroyed_at as at,p.ship_id is not null as published
      from player_ship_loss l left join published_loss p on p.ship_id=l.ship_id
      where l.owner_id=$1 order by l.destroyed_at desc,l.ship_id desc limit 50`,
        [s.characterId],
      );
      return { err: null, payload: { createdAt: key?.created_at ?? null, losses } };
    },
    { readOnly: true },
  );
  game.registerHandler(MsgType.PublicDataAction, async (s, p) => {
    if (p.action === 'issue') {
      const key = randomBytes(32).toString('base64url');
      await game.db.query(
        `insert into public_api_key(character_id,digest,created_at) values ($1,$2,$3)
        on conflict(character_id) do update set digest=excluded.digest,created_at=excluded.created_at,requests='{}'`,
        [s.characterId, digest(key), game.now()],
      );
      return { err: null, payload: { key } };
    }
    if (p.action === 'revoke') {
      await game.db.query('delete from public_api_key where character_id=$1', [s.characterId]);
      return { err: null };
    }
    if (p.action === 'share' && positive(p.ship) && typeof p.enabled === 'boolean') {
      const [row] = await game.db.query('select 1 from player_ship_loss where ship_id=$1 and owner_id=$2', [p.ship, s.characterId]);
      if (!row) return { err: { code: 'NO_PERMISSION' } };
      if (p.enabled) await game.db.query('insert into published_loss values($1,$2) on conflict do nothing', [p.ship, s.characterId]);
      else await game.db.query('delete from published_loss where ship_id=$1 and published_by=$2', [p.ship, s.characterId]);
      return { err: null };
    }
    return { err: { code: 'INVALID_INPUT' } };
  });
}

export function publicDataRouter(game: GameServer) {
  // 从原始地图复制静态区域、节点和星门，运行时建筑及临时星系不进入此接口。
  const base = loadStarMap();
  const map = {
    version: base.version,
    regions: Object.values(base.regions).map(({ id, name, quadrant, capitalSystemId }) => ({ id, name, quadrant, capitalSystemId })),
    systems: Object.values(base.systems).map(({ id, name, regionId, pos, star, security }) => ({
      id,
      name,
      regionId,
      pos,
      star,
      security,
    })),
    gates: Object.values(base.gates).map(({ id, systemId, destSystemId }) => ({ id, systemId, destSystemId })),
  };
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'GET') return json(res, 405, { error: 'method' });
    const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
    if (!token) return json(res, 401, { error: 'key_required' });
    const now = game.now();
    const auth = await game.db.tx(async (q) => {
      const [row] = await q.query<{ character_id: number; requests: (number | string)[] }>(
        `select k.character_id,k.requests from public_api_key k
        join character c on c.id=k.character_id join account a on a.id=c.account_id
        where digest=$1 and a.status='active' for update of k`,
        [digest(token)],
      );
      if (!row) return { status: 401 };
      const recent = row.requests.map(Number).filter((t) => t > now - 60_000);
      if (recent.length >= 60) return { status: 429, retry: Math.max(1, Math.ceil((recent[0] + 60_000 - now) / 1000)) };
      await q.query('update public_api_key set requests=$2::bigint[] where character_id=$1', [row.character_id, [...recent, now]]);
      return { status: 200, id: row.character_id };
    });
    if (auth.status === 429) return json(res, 429, { error: 'rate_limit' }, { 'Retry-After': String(auth.retry) });
    if (!auth.id) return json(res, 401, { error: 'invalid_key' });
    const path = url.pathname.slice('/api/public/v1/'.length),
      cutoff = now - delay;
    if (path === 'map') return json(res, 200, map);
    if (path === 'config') {
      const { version, ships, modules, recipes, names } = game.pack;
      return json(res, 200, { version, ships, modules, recipes, names });
    }
    if (path === 'market/daily') {
      const region = Number(url.searchParams.get('region')),
        item = url.searchParams.get('item') ?? '';
      if (!positive(region) || !base.regions[region] || !Object.hasOwn(game.pack.items, item))
        return json(res, 400, { error: 'region_or_item' });
      const day = dayOf(cutoff);
      const history = (await dayRows(game.db, region, item, day - 364)).filter((r) => r.day < day && r.volume > 0);
      const [partial] = await aggregateTrades(game.db, day * DAY_MS, cutoff, { regionId: region, typeKey: item });
      return json(res, 200, {
        through: cutoff,
        days: [...history, ...(partial ? [{ ...partial, day }] : [])].map((r) => ({
          day: r.day,
          open: r.open,
          high: r.high,
          low: r.low,
          close: r.close,
          vwap: r.vwap,
          volume: r.volume,
        })),
      });
    }
    if (path === 'kills') {
      const rows = await game.db.query(
        `select l.ship_id as id,l.type_key as hull,l.system_id as system,l.destroyed_at as at,c.name as pilot
        from published_loss p join player_ship_loss l on l.ship_id=p.ship_id join character c on c.id=l.owner_id
        where l.destroyed_at<=$1 order by l.destroyed_at desc,l.ship_id desc limit 100`,
        [cutoff],
      );
      return json(res, 200, { through: cutoff, reports: rows });
    }
    const profile = /^profiles\/(\d+)$/.exec(path);
    if (profile && positive(Number(profile[1]))) {
      const id = Number(profile[1]);
      const [blocked] = await game.db.query(
        'select 1 from contact_block where (character_id=$1 and target_id=$2) or (character_id=$2 and target_id=$1)',
        [auth.id, id],
      );
      if (blocked) return json(res, 404, { error: 'not_found' });
      const row = await profileRow(game.db, id);
      if (row)
        return json(res, 200, {
          id: row.id,
          name: row.name,
          origin: row.origin_faction,
          portrait: row.portrait,
          corporation: row.corp,
          title: row.title,
          rank: row.rank,
        });
    }
    return json(res, 404, { error: 'not_found' });
  };
}
