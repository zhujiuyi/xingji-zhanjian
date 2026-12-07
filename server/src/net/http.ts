import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

/** 名字规则：1～16 个字符，不含控制字符和空白首尾。 */
export function validName(name: unknown): name is string {
  return typeof name === 'string' && /^[^\s\p{C}][^\p{C}]{0,15}$/u.test(name) && name.trim() === name;
}

const COOKIE = 'xj_sid';
const TICKET_TTL_MS = 30_000;

/**
 * M0 的账号：只填名字的访客登录（正式账号系统见《系统流程补遗》第 2 章，M1 起接入）。
 * 会话 Cookie → 名字；票据一次性、30 秒有效（《数据与协议规格》2.1）。
 */
export class AuthStore {
  private readonly sessions = new Map<string, string>();
  private readonly tickets = new Map<string, { name: string; expires: number }>();

  login(name: string): string {
    const sid = randomBytes(16).toString('hex');
    this.sessions.set(sid, name);
    return sid;
  }

  nameOf(req: IncomingMessage): string | null {
    const sid = parseCookie(req.headers.cookie ?? '')[COOKIE];
    return sid ? (this.sessions.get(sid) ?? null) : null;
  }

  issueTicket(name: string): string {
    const t = randomBytes(16).toString('hex');
    this.tickets.set(t, { name, expires: Date.now() + TICKET_TTL_MS });
    return t;
  }

  consumeTicket(ticket: string | null): string | null {
    if (!ticket) return null;
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!t || t.expires < Date.now()) return null;
    return t.name;
  }
}

function parseCookie(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

/** HTTP 路由：登录、换票据、状态页。 */
export function makeHttpHandler(auth: AuthStore, status: () => unknown) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'POST' && url.pathname === '/api/login') {
        const body = (await readJson(req)) as { name?: unknown };
        if (!validName(body.name)) return json(res, 400, { code: 'INVALID_INPUT', params: { field: 'name' } });
        const sid = auth.login(body.name);
        return json(res, 200, { name: body.name }, { 'set-cookie': `${COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax` });
      }
      if (req.method === 'POST' && url.pathname === '/api/ws-ticket') {
        const name = auth.nameOf(req);
        if (!name) return json(res, 401, { code: 'NO_PERMISSION' });
        return json(res, 200, { ticket: auth.issueTicket(name) });
      }
      if (req.method === 'GET' && url.pathname === '/status') return json(res, 200, status());
      json(res, 404, { code: 'INVALID_INPUT' });
    } catch {
      json(res, 400, { code: 'INVALID_INPUT' });
    }
  };
}
