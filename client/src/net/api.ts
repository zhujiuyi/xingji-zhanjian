import type { FactionKey } from '@xj/shared/config/types';
import type { PortraitKey } from '@xj/shared/appearance/types';

/** HTTP 接口（M1 计划任务 5、12）。会话用 HttpOnly Cookie，所有请求带 credentials。 */

export interface Me {
  account: { id: number; username: string; role: string };
  character: { id: number; name: string; faction: FactionKey; background: string; backgroundName: string; portrait?: PortraitKey } | null;
  fallenFactions?: FactionKey[];
  /** 删除角色冷静期中：申请时刻、执行时刻、是否同时注销账号。 */
  deletion?: CharacterDeletion | null;
}

export interface CharacterDeletion {
  requestedAt: number;
  executeAt: number;
  withAccount: boolean;
}

export interface ApiError {
  code: string;
  params?: Record<string, unknown>;
}

async function post(path: string, body: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    credentials: 'include',
  });
  let data: Record<string, unknown> = {};
  try {
    data = (await r.json()) as Record<string, unknown>;
  } catch {
    // 空回应
  }
  return { ok: r.ok, data };
}

export async function me(): Promise<Me | null> {
  const r = await fetch('/api/me', { credentials: 'include' });
  if (!r.ok) return null;
  return (await r.json()) as Me;
}

export async function login(username: string, password: string): Promise<ApiError | null> {
  const r = await post('/api/login', { username, password });
  return r.ok ? null : (r.data as unknown as ApiError);
}

export async function register(username: string, password: string): Promise<ApiError | null> {
  const r = await post('/api/register', { username, password });
  return r.ok ? null : (r.data as unknown as ApiError);
}

export async function requestDeletion(password: string, withAccount: boolean): Promise<ApiError | CharacterDeletion> {
  const r = await post('/api/character/delete', { password, withAccount });
  return r.data as unknown as ApiError | CharacterDeletion;
}

export async function cancelDeletion(): Promise<boolean> {
  return (await post('/api/character/delete/cancel', {})).ok;
}

export async function logout(): Promise<void> {
  await post('/api/logout', {});
}

export async function createCharacter(name: string, faction: FactionKey, background: string, portrait?: PortraitKey): Promise<ApiError | null> {
  const r = await post('/api/character', { name, faction, background, portrait });
  return r.ok ? null : (r.data as unknown as ApiError);
}

/** 把接口错误转成中文提示。 */
export function apiErrorText(e: ApiError): string {
  const p = e.params ?? {};
  if (e.code === 'RATE_LIMITED') return '尝试太频繁，请一分钟后再试';
  if (e.code === 'NO_PERMISSION') {
    if (p.reason === 'locked') return '密码错误次数过多，账号锁定 15 分钟';
    return '用户名或密码不对';
  }
  if (e.code === 'ALREADY_TAKEN') return p.field === 'username' ? '这个用户名已经注册过' : p.field === 'name' ? '这个名字已被使用' : '每个账号只能有一个角色';
  if (e.code === 'INVALID_INPUT') {
    if (p.field === 'password') return '请输入密码（最多 128 位）';
    if (p.field === 'username') return '用户名须为 2～32 个字符，不能含空格';
    if (p.field === 'name') return '名字须为 2～12 个字（中文、字母、数字）';
    if (p.field === 'portrait') return '请选择一个角色头像';
    if (p.reason === 'corpLeader') return '军团长须先移交职位或解散军团';
    if (p.reason === 'factionLeader') return '势力领袖须先让位';
    if (p.reason === 'alreadyDeleting') return '角色已在删除冷静期中';
  }
  return '操作失败';
}
