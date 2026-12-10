import { focusSystem } from '../../map/mapNav';
import { mapRuntime } from '../../map/mapScene';
import { openWindowIntent, useUi, type FactionTab, type WindowKey } from '../../state/store';

/**
 * 通知“前往”与地址栏 `?goto=` 的跳转（M6 任务 15，工程决定 14）：
 * `system:<星系>`、`planet:<星球>` 打开战略地图并定位；`report:<战报>` 打开战报窗口；`window:<窗口键>[:<页签>]` 打开窗口（势力窗口带页签）。
 * 不认识的目标忽略。
 */
export function runGoto(goto: string | null | undefined): void {
  if (!goto) return;
  const [kind, a, b] = goto.split(':');
  const ui = useUi.getState();
  if (kind === 'system' || kind === 'planet') {
    let systemId = Number(a);
    if (kind === 'planet') systemId = mapRuntime.ensure().map.planets[Number(a)]?.systemId ?? NaN;
    if (!Number.isSafeInteger(systemId)) return;
    ui.set({ windows: { ...ui.windows, map: 'strategic' } });
    setTimeout(() => focusSystem(systemId), 0);
    return;
  }
  if (kind === 'report') {
    const reportId = Number(a);
    openWindowIntent('battleReports', Number.isSafeInteger(reportId) && reportId > 0 ? { reportId } : undefined);
    return;
  }
  if (kind === 'window' && a) {
    if (a === 'faction') openWindowIntent('faction', b ? { tab: b as FactionTab } : undefined);
    else if (a === 'military' && b === 'delegation') openWindowIntent('military', { tab: 'delegation' });
    else if (a === 'mail') {
      const id = Number(b);
      openWindowIntent('mail', { id: Number.isSafeInteger(id) && id > 0 ? id : undefined });
    }
    else if (a in ui.windows) ui.set({ windows: { ...ui.windows, [a as WindowKey]: true } });
  }
}

/** 启动时解析地址栏的 `?goto=`（手动分享的游戏链接），跳转后从地址栏去掉 */
export function consumeUrlGoto(): void {
  const url = new URL(window.location.href);
  const g = url.searchParams.get('goto');
  if (!g) return;
  url.searchParams.delete('goto');
  window.history.replaceState(null, '', url.pathname + (url.search ? url.search : '') + url.hash);
  runGoto(g);
}
