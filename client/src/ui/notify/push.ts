import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';

/** VAPID 公钥（base64url）→ applicationServerKey */
export function vapidKeyBytes(base64url: string): Uint8Array {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * 在本浏览器开启推送（M6 任务 15）：登记 Service Worker（/sw.js）、请求通知权限、订阅 PushManager，把订阅交给服务器（PushSubscribe 543）。
 * 返回给玩家看的结果文字。
 */
export async function subscribePush(vapidPublicKey: string): Promise<string> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return '这个浏览器不支持推送';
  if ((await Notification.requestPermission()) !== 'granted') return '没有获得通知权限';
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyBytes(vapidPublicKey) as BufferSource }));
  const j = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  if (!j.endpoint || !j.keys?.p256dh || !j.keys?.auth) return '订阅失败';
  const label = `${navigator.platform || '浏览器'} · ${new Date().toLocaleDateString('zh-CN')}`;
  const r = await act.req(MsgType.PushSubscribe, { endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth }, label });
  return r.ok ? '本浏览器已开启推送' : '订阅登记失败';
}
