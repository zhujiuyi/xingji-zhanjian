import { useEffect, useState } from 'react';
import { comboFromEvent, comboLabel, FIXED_KEYBINDS, KEYBIND_ACTIONS, KEYBIND_CONTEXTS, keybindAction } from '@xj/shared/input/keybinds';
import { saveKeybinds } from '../../game/actions';
import { useDesktop } from '../../state/desktop';
import { LayoutPanel } from './LayoutPanel';
import { OverviewPanel } from './OverviewPanel';
import { PublicDataPanel } from './PublicDataPanel';
import { AccountPanel } from './AccountPanel';
import { GraphicsPanel } from './GraphicsPanel';
import { AudioPanel } from './AudioPanel';
import { useKeybinds } from '../../input/bindings';
import { toggleWindowKey } from '../../state/store';
import { Window } from '../Window';
import { assignBinding, captureMessage, checkCapture, resetBinding } from './keybindEdit';

const labelOf = (id: string) => keybindAction(id)?.label ?? id;

/**
 * 设置 → 键位（《操作与界面设计》第 9 章）：按上下文分组列出可改键的动作。
 * 点一行后按下新组合键：浏览器保留键（9.6）不允许；同一上下文已有动作用这个键时确认覆盖（被覆盖的变为未绑定）；Esc 取消。
 * 修改立即生效，并保存到账号（SaveKeybinds 761）。
 */
export function KeybindsWindow() {
  const layoutMenu=useDesktop(s=>s.layoutMenu);
  const [page,setPage]=useState<'keys'|'layout'|'overview'|'graphics'|'audio'|'public'|'account'>(layoutMenu?'layout':'keys');
  useEffect(()=>{if(layoutMenu)setPage('layout');},[layoutMenu]);
  useEffect(()=>()=>useDesktop.setState({layoutMenu:false}),[]);
  const bindings = useKeybinds((s) => s.bindings);
  const overrides = useKeybinds((s) => s.overrides);
  const [capturing, setCapturing] = useState<string | null>(null);
  const [msg, setMsg] = useState('');

  const save = async (next: Record<string, string | null>, text: string) => {
    if (await saveKeybinds(next)) setMsg(text);
  };

  useEffect(() => {
    if (!capturing) return;
    const h = (e: KeyboardEvent) => {
      // 捕获阶段拦下，避免触发游戏快捷键
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setCapturing(null);
        setMsg('已取消');
        return;
      }
      if (e.metaKey) {
        setMsg('Win 键是系统保留键，不能绑定');
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return; // 只按了修饰键，等主键
      const id = capturing;
      const r = checkCapture(useKeybinds.getState().bindings, id, combo);
      if (r.kind === 'reserved' || r.kind === 'fixed') {
        setMsg(captureMessage(r, labelOf));
        return;
      }
      setCapturing(null);
      if (r.kind === 'conflict' && !window.confirm(captureMessage(r, labelOf))) {
        setMsg('未修改');
        return;
      }
      void save(assignBinding(useKeybinds.getState().bindings, id, r.combo), `“${labelOf(id)}”改为 ${comboLabel(r.combo)}`);
    };
    window.addEventListener('keydown', h, true);
    return () => window.removeEventListener('keydown', h, true);
  }, [capturing]);

  const changed = Object.keys(overrides).length;
  return (
    <Window
      id="settings-keybinds"
      title={page==='keys'?'设置 · 键位':page==='layout'?'设置 · 界面布局':page==='graphics'?'设置 · 画质':page==='audio'?'设置 · 音频':page==='public'?'设置 · 开放数据':page==='account'?'设置 · 账号':'设置 · 总览'}
      def={{ x: 380, y: 80, w: 560, h: 640 }}
      extra={<button onClick={() => toggleWindowKey('settings')}>×</button>}
    >
      <div className="tabs">{([['keys','键位'],['layout','界面布局'],['overview','总览'],['graphics','画质'],['audio','音频'],['public','开放数据'],['account','账号']] as const).map(([k,label])=>
        <button key={k} className={k===page?'active':''} onClick={()=>{setPage(k);setCapturing(null);useDesktop.setState({layoutMenu:k==='layout'});}}>{label}</button>)}</div>
      {page==='layout'?<LayoutPanel/>:page==='overview'?<OverviewPanel/>:page==='graphics'?<GraphicsPanel/>:page==='audio'?<AudioPanel/>:page==='public'?<PublicDataPanel/>:page==='account'?<AccountPanel/>:<div style={{ height: 'calc(100% - 32px)', display: 'flex', flexDirection: 'column' }}>
        <div className="row" style={{ padding: '6px 8px', gap: 8, alignItems: 'center' }}>
          <span style={{ flex: 1, color: capturing ? 'var(--warn, #f5d90a)' : 'var(--text2)' }}>
            {capturing ? `为“${labelOf(capturing)}”按下新的组合键（Esc 取消）` : msg || '点一行后按下新的组合键。改动立即生效并保存到账号。'}
          </span>
          <button
            disabled={!changed}
            onClick={() => {
              if (window.confirm('全部键位恢复默认？')) void save({}, '已全部恢复默认');
            }}
          >
            全部恢复默认
          </button>
        </div>
        <div style={{ overflow: 'auto', flex: 1 }}>
          {KEYBIND_CONTEXTS.map((ctx) => (
            <div key={ctx.key}>
              <h4 style={{ margin: '10px 8px 4px' }}>{ctx.label}</h4>
              <table className="grid" style={{ width: '100%' }}>
                <tbody>
                  {KEYBIND_ACTIONS.filter((a) => a.context === ctx.key).map((a) => {
                    const cur = bindings[a.id];
                    const isDefault = cur === a.def;
                    return (
                      <tr
                        key={a.id}
                        className={capturing === a.id ? 'active' : ''}
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          setMsg('');
                          setCapturing(a.id);
                        }}
                      >
                        <td>{a.label}</td>
                        <td className="mono" style={{ width: 130, color: isDefault ? undefined : 'var(--ok)' }}>
                          {capturing === a.id ? '请按键…' : cur ? comboLabel(cur) : '未绑定'}
                        </td>
                        <td style={{ width: 150, textAlign: 'right' }} onClick={(e) => e.stopPropagation()}>
                          {cur != null && (
                            <button onClick={() => void save(assignBinding(bindings, a.id, null), `“${a.label}”已解除绑定`)}>解除</button>
                          )}
                          <button
                            disabled={isDefault}
                            title={`默认：${comboLabel(a.def)}`}
                            onClick={() => void save(resetBinding(bindings, a.id), `“${a.label}”已恢复默认 ${comboLabel(a.def)}`)}
                          >
                            恢复默认
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {FIXED_KEYBINDS.filter((f) => f.context === ctx.key).map((f) => (
                    <tr key={f.label} style={{ color: 'var(--text3)' }}>
                      <td>{f.label}</td>
                      <td className="mono" colSpan={2}>
                        {f.keys}（固定）
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      </div>}
    </Window>
  );
}

