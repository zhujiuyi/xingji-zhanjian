import { useDesktop } from '../state/desktop';

const dayMs = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

export function displayDate(at: number, openedAt: number | null, timeZone?: string): string {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('zh-CN', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(zone, format);
  }
  const real = format.format(at);
  if (openedAt == null || at < openedAt) return real;
  const days = Math.floor(at / dayMs) - Math.floor(openedAt / dayMs);
  const d = new Date(Date.UTC(200, 0, 1) + days * dayMs);
  return `万象历 ${d.getUTCFullYear()} 年 ${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日 · ${real}`;
}
export function gameDate(at: number): string {
  const { openedAt, prefs } = useDesktop.getState();
  return displayDate(at, openedAt, prefs.timeZone);
}
