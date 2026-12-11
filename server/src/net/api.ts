import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { FactionKey } from '@xj/shared/config/types';
import type { GmRoute } from '../admin/router';
import type { AuthService } from '../auth/authService';
import { SESSION_TTL_MS } from '../auth/authService';
import type { BackgroundKey, CharacterService } from '../character/characterService';
import { BACKGROUND_NAME } from '../character/characterService';
import type { AccountLifecycle } from '../account/lifecycle';
import type { Db } from '../db/db';
import { findAccountById } from '../db/repos/accountRepo';

export const COOKIE = 'xj_session';

export function parseCookie(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

/** 受信代理把客户端地址归一为单个 IP。直接连接使用 TCP 对端地址。 */
export function clientIp(req: IncomingMessage, trustProxy = false): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (trustProxy && typeof forwarded === 'string' && isIP(forwarded.trim())) return forwarded.trim();
  return req.socket.remoteAddress || '?';
}

export interface ApiDeps {
  db: Db;
  auth: AuthService;
  characters: CharacterService;
  lifecycle?: AccountLifecycle;
  status: () => Promise<{ ready: boolean }>;
  gm?: GmRoute;
  publicData?: (req:IncomingMessage,res:ServerResponse,url:URL)=>Promise<void>;
  /** HTTPS 部署时给 Cookie 加 Secure */
  secureCookie?: boolean;
  trustProxy?: boolean;
}

/**
 * HTTP 接口（M1 计划任务 5；《系统流程补遗》第 2 章，《数据与协议规格》2.1）：
 * 注册、登录、登出、查询本人、建角色、换 WebSocket 票据、状态页。
 */
export function makeApiHandler(d: ApiDeps) {
  const cookie = (token: string, maxAgeS: number) =>
    `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${d.secureCookie ? '; Secure' : ''}`;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const path = url.pathname;
      if (req.method === 'GET' && path === '/status') {
        const status = await d.status();
        return json(res, status.ready ? 200 : 503, status, { 'cache-control': 'no-store' });
      }
      if(path.startsWith('/api/public/v1/')&&d.publicData)return await d.publicData(req,res,url);
      if (path.startsWith('/api/gm/') && d.gm) return d.gm(req, res, url);
      const token = parseCookie(req.headers.cookie)[COOKIE];

      if (req.method === 'POST' && path === '/api/register') {
        const b = await readJson(req);
        const r = await d.auth.register(String(b.username ?? ''), String(b.password ?? ''), clientIp(req, d.trustProxy));
        if ('code' in r) return json(res, r.code === 'RATE_LIMITED' ? 429 : 400, r);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/login') {
        const b = await readJson(req);
        const r = await d.auth.login(String(b.username ?? ''), String(b.password ?? ''), clientIp(req, d.trustProxy));
        if ('code' in r) return json(res, r.code === 'RATE_LIMITED' ? 429 : 401, r);
        return json(res, 200, { ok: true }, { 'set-cookie': cookie(r.token, Math.floor(SESSION_TTL_MS / 1000)) });
      }
      if (req.method === 'POST' && path === '/api/logout') {
        if (token) await d.auth.logout(token);
        return json(res, 200, { ok: true }, { 'set-cookie': cookie('', 0) });
      }

      // 以下需要登录
      const s = await d.auth.verifySession(token);
      if (!s) return json(res, 401, { code: 'NO_PERMISSION' });

      if (req.method === 'GET' && path === '/api/me') {
        const acc = await findAccountById(d.db, s.accountId);
        const c = await d.characters.byAccount(s.accountId);
        const fallen = c ? [] : await d.db.query<{ faction_key: FactionKey }>(`select faction_key from npc_faction_state where fallen_at is not null`);
        return json(res, 200, {
          account: { id: acc!.id, username: acc!.username, role: acc!.role },
          fallenFactions: fallen.map((row) => row.faction_key),
          deletion: c && d.lifecycle ? await d.lifecycle.state(s.accountId) : null,
          character: c
            ? {
                id: c.id,
                name: c.name,
                faction: c.origin_faction,
                portrait: c.portrait,
                background: c.background,
                backgroundName: BACKGROUND_NAME[c.origin_faction as FactionKey]?.[c.background as BackgroundKey] ?? c.background,
              }
            : null,
        });
      }
      if (req.method === 'POST' && path === '/api/character') {
        const b = await readJson(req);
        const r = await d.characters.create(s.accountId, {
          name: String(b.name ?? ''),
          faction: b.faction as FactionKey,
          background: b.background as BackgroundKey,
          portrait: b.portrait,
        });
        return 'code' in r ? json(res, 400, r) : json(res, 200, { ok: true, id: r.id });
      }
      if (req.method === 'POST' && path === '/api/character/delete' && d.lifecycle) {
        const b = await readJson(req);
        const r = await d.lifecycle.request(s.accountId, String(b.password ?? ''), b.withAccount === true, clientIp(req, d.trustProxy));
        if ('code' in r) return json(res, r.code === 'RATE_LIMITED' ? 429 : 400, r);
        return json(res, 200, r);
      }
      if (req.method === 'POST' && path === '/api/character/delete/cancel' && d.lifecycle) {
        return (await d.lifecycle.cancel(s.accountId)) ? json(res, 200, { ok: true }) : json(res, 400, { code: 'INVALID_INPUT' });
      }
      if (req.method === 'POST' && path === '/api/ws-ticket') {
        return json(res, 200, { ticket: d.auth.issueTicket(s.accountId) });
      }
      json(res, 404, { code: 'INVALID_INPUT' });
    } catch {
      json(res, 400, { code: 'INVALID_INPUT' });
    }
  };
}
