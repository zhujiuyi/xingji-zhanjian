import { useEffect, useState } from 'react';
import { KEYBIND_ACTIONS } from '@xj/shared/input/keybinds';
import { EXTRA_ALT_WINDOWS, SIDE_MENU_WINDOWS } from '../state/store';

/**
 * 需要实测的组合键（《操作与界面设计》第 9 章用到的、可能被浏览器占用的）。
 * 窗口快捷键取自窗口热键表的默认键位（资产 Alt+Y 等）；模块键取自键位表（第 7 槽默认 F9、Shift+F9）。
 */
export const COMBOS = [...new Set([
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'Shift+F1', 'Shift+F5', 'Shift+F9', 'Tab', 'Shift+Tab', 'Alt+1', 'Alt+2', 'Alt+9',
  'Ctrl+1', 'Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+R', 'Ctrl+S', 'Ctrl+F', 'Ctrl+D',
  'Ctrl+F5', 'Ctrl+Shift+U', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Alt+D', 'Alt+E', 'Alt+F',
  'Alt+Tab', 'Alt+Space', 'Alt+Left', 'Alt+F4', 'Super', 'Escape', 'Home', 'Backspace',
  ...SIDE_MENU_WINDOWS.map(w => w.hotkey),
  ...EXTRA_ALT_WINDOWS.map(w => w.hotkey),
  ...KEYBIND_ACTIONS.filter((a) => a.id.startsWith('module.') || a.id === 'window.map' || a.id === 'window.strategic').map((a) => a.def),
  'Alt+A',
].filter((combo): combo is string => combo !== null))];

function comboOf(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey || e.key === 'Meta' || e.key === 'OS') parts.push('Super');
  let k = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  if (e.code.startsWith('Digit')) k = e.code.slice(5);
  if (k === 'ArrowLeft') k = 'Left';
  if (k === ' ') k = 'Space';
  if (!['Control', 'Alt', 'Shift', 'Meta', 'OS'].includes(e.key)) parts.push(k);
  return parts.join('+');
}

/**
 * 按键实测页（地址加 ?keytest）：逐个按下列表里的组合键，记录页面能否收到、能否阻止浏览器默认行为。
 * 收不到的组合（被浏览器或系统占用）保持“未收到”。结果可复制到《操作与界面设计》9.6。
 */
export function KeyTest() {
  const [seen, setSeen] = useState<Record<string, string>>({});
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const c = comboOf(e);
      e.preventDefault();
      setSeen((s) => ({ ...s, [c]: e.defaultPrevented ? '收到，已拦截' : '收到，未能拦截' }));
    };
    window.addEventListener('keydown', h);
    const before = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', before);
    return () => {
      window.removeEventListener('keydown', h);
      window.removeEventListener('beforeunload', before);
    };
  }, []);
  const text = COMBOS.map((c) => `| ${c} | ${seen[c] ?? '未收到'} |`).join('\n');
  return (
    <div style={{ padding: 20, height: '100%', overflow: 'auto', userSelect: 'text' }}>
      <h2>按键实测</h2>
      <p>逐个按下下面的组合键。页面被关闭或切走的组合，说明被浏览器占用。全屏模式（F11）下可以再测一遍。</p>
      <table className="grid" style={{ width: 400 }}>
        <tbody>
          {COMBOS.map((c) => (
            <tr key={c}>
              <td className="mono">{c}</td>
              <td style={{ color: seen[c] ? 'var(--ok)' : 'var(--text3)' }}>{seen[c] ?? '未收到'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>结果（可复制）：</p>
      <textarea readOnly value={`| 组合键 | 结果 |\n|---|---|\n${text}`} style={{ width: 400, height: 200, background: '#0b0e13', color: '#e6eaf0' }} />
    </div>
  );
}
