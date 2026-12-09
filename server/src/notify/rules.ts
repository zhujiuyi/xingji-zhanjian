import type { NotifyConfig } from '@xj/shared/config/types';
import {
  NOTIFY_CHANNELS,
  NOTIFY_EVENT_TYPES,
  NOTIFY_LEVELS,
  type NotificationSettings,
  type NotifyChannel,
  type NotifyEventType,
  type NotifyLevel,
  type NotifyPreset,
} from '@xj/shared/notify/types';

/**
 * 离线通知的纯规则（《宇宙结构与社交设计》12.3～12.5；M6 计划工程决定 14）：渠道计算（事件默认 ∩ 预设，站内始终保留）、
 * 免打扰、外推最低级别、合并键模板、外推正文的情报过滤与截断、设置校验。没有副作用，测试可直接调用。
 */

export const LEVEL_RANK: Record<NotifyLevel, number> = { normal: 0, important: 1, urgent: 2 };

/** 当天分钟数（按玩家时区偏移） */
export function localMinuteOfDay(at: number, tzOffsetMin: number): number {
  const m = Math.floor(at / 60_000) + tzOffsetMin;
  return ((m % 1440) + 1440) % 1440;
}

/** 是否在免打扰时段：start = end 为关闭；start > end 表示跨午夜 */
export function inDnd(at: number, dnd: { start: number; end: number; tzOffsetMin: number }): boolean {
  if (dnd.start === dnd.end) return false;
  const m = localMinuteOfDay(at, dnd.tzOffsetMin);
  return dnd.start < dnd.end ? m >= dnd.start && m < dnd.end : m >= dnd.start || m < dnd.end;
}

/** 某事件对某玩家的渠道（站内始终有）：预设 = 事件默认 ∩ 预设该级别允许的；custom = 玩家矩阵（没写的类型按事件默认） */
export function channelsFor(cfg: NotifyConfig, s: NotificationSettings, type: NotifyEventType, level: NotifyLevel): NotifyChannel[] {
  const def = cfg.events[type]?.channels ?? ['inApp'];
  let list: readonly NotifyChannel[];
  if (s.preset === 'custom') list = s.matrix[type] ?? def;
  else {
    const allow = cfg.presets[s.preset]?.[level] ?? ['inApp'];
    list = def.filter((c) => allow.includes(c));
  }
  return NOTIFY_CHANNELS.filter((c) => c === 'inApp' || list.includes(c));
}

/**
 * 外推渠道（12.3 第 2～5 步）：按设置过滤 → 低于外推最低级别不外推 → 在线且最近有操作只发站内（除非“总是外推”）
 * → 免打扰时段里只有紧急级（且开了穿透）外推。返回 email / push 的子集。
 */
export function externalChannels(
  cfg: NotifyConfig,
  s: NotificationSettings,
  type: NotifyEventType,
  level: NotifyLevel,
  ctx: { at: number; active: boolean },
): ('email' | 'push')[] {
  const ch = channelsFor(cfg, s, type, level).filter((c): c is 'email' | 'push' => c !== 'inApp');
  if (!ch.length) return [];
  if (LEVEL_RANK[level] < LEVEL_RANK[s.minLevel]) return [];
  if (ctx.active && !s.alwaysExternal) return [];
  if (inDnd(ctx.at, s.dnd) && !(level === 'urgent' && s.dnd.urgentBypass)) return [];
  return ch;
}

/**
 * 合并键（12.3 第 4 步：事件类型 + 星球或舰队编号）：显式给的键前面补事件类型；否则按配置模板 `<前缀>:{字段}` 用负载 data 替换。
 * 模板里有字段缺失 = 不合并（返回 null）。
 */
export function mergeKeyOf(type: NotifyEventType, template: string | undefined, data: Record<string, unknown> | undefined, explicit?: string): string | null {
  if (explicit) return explicit.startsWith(`${type}:`) ? explicit : `${type}:${explicit}`;
  if (!template) return null;
  let missing = false;
  const filled = template.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = data?.[k];
    if (v == null || v === '') {
      missing = true;
      return '';
    }
    return String(v);
  });
  return missing ? null : `${type}:${filled}`;
}

/**
 * 外推正文的情报过滤（12.4：邮件和推送只写星系、星球、大致兵力和时间，不写舰队编成）：把舰船型号名替换成“舰船”。
 * 外推正文本来就应由发出方按 12.4 单独写（externalText）；这里是兜底。shipNames 按长度降序。
 */
export function scrubComposition(text: string, shipNames: readonly string[]): string {
  let out = text;
  for (const n of shipNames) if (n && out.includes(n)) out = out.split(n).join('舰船');
  return out;
}

/** 截断到 max 个字（按码点），超出加省略号 */
export function clip(text: string, max: number): string {
  const cps = [...text];
  return cps.length <= max ? text : `${cps.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/** 时间显示：玩家本地时间（按免打扰的时区偏移）+ UTC 偏移 */
export function formatTime(at: number, tzOffsetMin: number): string {
  const d = new Date(at + tzOffsetMin * 60_000);
  const p = (n: number) => String(n).padStart(2, '0');
  const sign = tzOffsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzOffsetMin);
  const tz = `UTC${sign}${Math.floor(abs / 60)}${abs % 60 ? `:${p(abs % 60)}` : ''}`;
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}（${tz}）`;
}

/** 跳转链接（`PUBLIC_BASE_URL/?goto=<goto>`）；没配置基地址为 null */
export function gotoUrl(base: string | null, goto: string | null): string | null {
  if (!base) return null;
  const b = base.replace(/\/+$/, '');
  if (!goto) return `${b}/`;
  // goto 只含字母数字和冒号（system:30000001），按规格原样写；其他字符才转义
  return `${b}/?goto=${/^[\w:.-]+$/.test(goto) ? goto : encodeURIComponent(goto)}`;
}

const PRESETS: readonly NotifyPreset[] = ['all', 'urgentOnly', 'inAppOnly', 'custom'];
const isInt = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;

/** 校验并规范化客户端提交的设置；不合法返回 null */
export function normalizeSettings(raw: unknown): NotificationSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<NotificationSettings>;
  if (!PRESETS.includes(s.preset as NotifyPreset)) return null;
  if (!NOTIFY_LEVELS.includes(s.minLevel as NotifyLevel)) return null;
  const d = s.dnd as NotificationSettings['dnd'] | undefined;
  if (!d || !isInt(d.start, 0, 1439) || !isInt(d.end, 0, 1439) || !isInt(d.tzOffsetMin ?? 0, -840, 840)) return null;
  const matrix: NotificationSettings['matrix'] = {};
  if (s.matrix != null) {
    if (typeof s.matrix !== 'object') return null;
    for (const [k, v] of Object.entries(s.matrix)) {
      if (!(NOTIFY_EVENT_TYPES as readonly string[]).includes(k) || !Array.isArray(v)) return null;
      if (!v.every((c) => (NOTIFY_CHANNELS as readonly string[]).includes(c))) return null;
      matrix[k as NotifyEventType] = NOTIFY_CHANNELS.filter((c) => c === 'inApp' || v.includes(c));
    }
  }
  return {
    matrix,
    preset: s.preset as NotifyPreset,
    dnd: { start: d.start, end: d.end, tzOffsetMin: d.tzOffsetMin ?? 0, urgentBypass: d.urgentBypass !== false },
    minLevel: s.minLevel as NotifyLevel,
    alwaysExternal: !!s.alwaysExternal,
  };
}
