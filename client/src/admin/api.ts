import { ERROR_TEXT, type ErrorCode } from '@xj/shared/protocol/errors';

export class ApiError extends Error {
  constructor(readonly status: number, detail: string) { super(detail); }
}

export async function request<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(`/api/gm/${path}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const code = payload?.code as ErrorCode | undefined;
    throw new ApiError(response.status, payload?.detail ?? (code && ERROR_TEXT[code]) ?? `请求失败 (${response.status})`);
  }
  return payload as T;
}

export function requestKey(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const dateText = (at: number): string => new Date(at).toLocaleString('zh-CN');
