import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GmAccountStatus } from '@xj/shared/admin/types';
import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import type { GameServer } from '../game';
import { clientIp, json, parseCookie, readJson } from '../net/api';
import { actionOf, GmError, integer, invalid, mapVersion, queryId, revision, text } from './inputs';
import { GM_SESSION_SECONDS, GmService } from './service';

export const GM_COOKIE = 'xj_gm_session';
export type GmRoute = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>;

const DAY = 86_400_000;
const statuses: readonly GmAccountStatus[] = ['active', 'banned', 'deleted'];

function checkPost(req: IncomingMessage): void {
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) throw new Error('host');
    } catch { throw new GmError(403, 'NO_PERMISSION'); }
  }
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return invalid('请求使用 JSON');
}

export function makeGmRouter(game: GameServer, secureCookie: boolean, trustProxy?: boolean): GmRoute {
  const service = new GmService(game);
  const cookie = (token: string, age: number) => `${GM_COOKIE}=${token}; Path=/api/gm; HttpOnly; SameSite=Strict; Max-Age=${age}${secureCookie ? '; Secure' : ''}`;

  return async (req, res, url) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const { pathname: path, searchParams: params } = url;
      const method = req.method;
      if (method === 'POST') checkPost(req);
      if (method === 'POST' && path === '/api/gm/login') {
        const body = await readJson(req);
        const username = text(body.username, 200, '用户名');
        if (typeof body.password !== 'string' || !body.password || body.password.length > 1024) return invalid('密码');
        const { actor, token } = await service.login(username, body.password, clientIp(req, trustProxy));
        return json(res, 200, actor, { 'set-cookie': cookie(token, GM_SESSION_SECONDS) });
      }
      const token = parseCookie(req.headers.cookie)[GM_COOKIE];
      const actor = await service.verify(token);
      if (method === 'POST' && path === '/api/gm/logout') {
        await service.logout(actor, token);
        return json(res, 200, { ok: true }, { 'set-cookie': cookie('', 0) });
      }
      if (!actor) throw new GmError(401, 'NO_PERMISSION');
      if (method === 'POST' && path === '/api/gm/password') {
        const body = await readJson(req);
        return json(res, 200, await service.changePassword(actor, String(body.oldPassword ?? ''), String(body.newPassword ?? ''), clientIp(req, trustProxy)));
      }
      // 首次登录（或被重置密码后）必须先改密，其余接口一律拒绝。
      if (actor.mustChangePassword && !(method === 'GET' && path === '/api/gm/me')) throw new GmError(403, 'NO_PERMISSION', '请先修改初始密码');
      if (method === 'GET') {
        if (path === '/api/gm/me') return json(res, 200, await service.me(actor));
        if (path === '/api/gm/sensitive-words') return json(res, 200, await service.sensitiveWords(actor));
        if (path === '/api/gm/accounts') {
          const status = params.get('status') as GmAccountStatus | null;
          if (status && !statuses.includes(status)) return invalid('账号状态');
          const query = text(params.get('q'), 200, '关键词', true);
          return json(res, 200, await service.accounts(actor, { query, status, before: queryId(params.get('before')), accountId: queryId(params.get('id')) }));
        }
        if (path === '/api/gm/character') {
          const charId = queryId(params.get('id')) ?? invalid('角色编号');
          return json(res, 200, await service.character(actor, charId, queryId(params.get('before'))));
        }
        if (path === '/api/gm/items') return json(res, 200, await service.catalog(actor, text(params.get('q'), 100, '物品搜索', true)));
        if (path === '/api/gm/simulation') {
          const faction = params.get('faction') as FactionKey | null;
          if (faction && !FACTIONS.includes(faction)) return invalid('势力');
          const until = params.has('until') ? integer(Number(params.get('until')), 0, Number.MAX_SAFE_INTEGER, '截止时间') : game.now();
          const from = params.has('from') ? integer(Number(params.get('from')), 0, until, '起始时间') : Math.max(0, until - 7 * DAY);
          if (until - from > 366 * DAY) return invalid('状态报表一次最多查询 366 天');
          return json(res, 200, await service.simulation(actor, { faction, from, until }));
        }
        if (path === '/api/gm/audit') {
          const until = params.has('until') ? integer(Number(params.get('until')), 0, Number.MAX_SAFE_INTEGER, '截止时间') : game.now();
          const from = params.has('from') ? integer(Number(params.get('from')), 0, until, '起始时间') : Math.max(0, until - 7 * DAY);
          if (until - from > 366 * DAY) return invalid('审计报表一次最多查询 366 天');
          return json(res, 200, await service.audit(actor, {
            before: queryId(params.get('before')), actorId: queryId(params.get('actor')), charId: queryId(params.get('char')), itemId: queryId(params.get('item')), from, until,
          }));
        }
        if (path === '/api/gm/map') return json(res, 200, await service.map(actor));
        if (path === '/api/gm/map/export') return json(res, 200, await service.exportMap(actor, mapVersion(params.get('base')), revision(params.has('rev') ? Number(params.get('rev')) : NaN)));
        if (path === '/api/gm/leagues') return json(res, 200, await service.leagues(actor, queryId(params.get('before'))));
      }
      if (method === 'POST' && path === '/api/gm/action') {
        const { action, requestKey } = await readJson(req);
        if (!action || typeof action !== 'object' || typeof requestKey !== 'string' || !/^[a-f0-9]{32}$/.test(requestKey)) return invalid('操作请求');
        return json(res, 200, await service.action(actor, actionOf(action as Record<string, unknown>), requestKey));
      }
      return json(res, 404, { code: 'INVALID_INPUT' });
    } catch (error) {
      if (error instanceof GmError) return json(res, error.status, { code: error.code, detail: error.detail });
      if (error instanceof SyntaxError || (error instanceof Error && error.message === 'body too large')) return json(res, 400, { code: 'INVALID_INPUT' });
      game.log(`GM 请求出错：${(error as Error).stack}`);
      return json(res, 500, { code: 'INTERNAL' });
    }
  };
}
