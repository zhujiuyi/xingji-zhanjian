import { useState } from 'react';
import { validLayout, type Scene } from '@xj/shared/settings/interface';
import { saveInterface, selectPreset } from '../../game/interfaceSettings';
import { layoutSnapshot, useDesktop } from '../../state/desktop';
import { useUi } from '../../state/store';

const scenes: Record<Scene, string> = { space: '太空', station: '停靠', command: '指挥视角', map: '地图' };
export function LayoutPanel() {
  const prefs = useDesktop((s) => s.prefs);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [selected, setSelected] = useState(prefs.active);
  const preset = prefs.presets.find((p) => p.id === selected) ?? prefs.presets[0];
  const store = async (replace: boolean) => {
    const id = replace ? preset.id : crypto.randomUUID();
    const title = name.trim() || (replace ? preset.name : '');
    if (!title) return;
    if (await saveInterface({ action: 'preset', id, name: title, layout: layoutSnapshot() })) {
      setSelected(id);
      setName('');
    }
  };
  const importText = async () => {
    try {
      const data = JSON.parse(text);
      if (!validLayout(data.layout) || typeof data.name !== 'string' || !data.name.trim() || data.name.length > 40) throw Error();
      const id = crypto.randomUUID();
      if (await saveInterface({ action: 'preset', id, name: data.name, layout: data.layout })) {
        setSelected(id);
        setText('');
      }
    } catch {
      useUi.getState().toast('布局文本无效');
    }
  };
  return (
    <div className="interface-options">
      <label>
        驾驶界面{' '}
        <select
          value={prefs.beginner ? 'beginner' : 'full'}
          onChange={(e) => void saveInterface({ action: 'beginner', enabled: e.target.value === 'beginner' })}
        >
          <option value="beginner">新手布局</option>
          <option value="full">完整布局</option>
        </select>
      </label>
      <h4>布局方案（{prefs.presets.length}/10）</h4>
      <div className="row">
        <select aria-label="布局方案" value={preset.id} onChange={(e) => setSelected(e.target.value)}>
          {prefs.presets.map((p, i) => (
            <option key={p.id} value={p.id}>
              {i + 1}. {p.name}
              {p.id === prefs.active ? '（当前）' : ''}
            </option>
          ))}
        </select>
        <button onClick={() => void selectPreset(preset.id)}>切换布局</button>
        <button
          disabled={prefs.presets.length <= 1}
          onClick={() => {
            if (window.confirm('删除这套布局？')) void saveInterface({ action: 'delete', id: preset.id });
          }}
        >
          删除
        </button>
      </div>
      <div className="row">
        <input placeholder="方案名称" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
        <button disabled={!name.trim() || prefs.presets.length >= 10} onClick={() => void store(false)}>
          另存当前布局
        </button>
        <button onClick={() => void store(true)}>用当前布局更新</button>
      </div>
      <h4>按场景切换</h4>
      {Object.entries(scenes).map(([key, label]) => (
        <label className="row" key={key}>
          {label}{' '}
          <select
            value={prefs.auto[key as Scene] ?? ''}
            onChange={(e) => void saveInterface({ action: 'auto', scene: key, id: e.target.value || null })}
          >
            <option value="">不自动切换</option>
            {prefs.presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ))}
      <h4>显示</h4>
      <label className="row">
        现实时间的时区{' '}
        <select
          value={prefs.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
          onChange={(e) => void saveInterface({ action: 'clock', timeZone: e.target.value })}
        >
          {[
            ...new Set([
              Intl.DateTimeFormat().resolvedOptions().timeZone,
              'UTC',
              ...((Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] }).supportedValuesOf?.('timeZone') ?? []),
            ]),
          ].map((z) => (
            <option key={z}>{z}</option>
          ))}
        </select>
      </label>
      <label>
        <input
          type="checkbox"
          checked={!!prefs.reducedMotion}
          onChange={(e) => void saveInterface({ action: 'motion', reduced: e.target.checked })}
        />
        关闭界面动效
      </label>
      <label><input type="checkbox" checked={prefs.shake!==false} onChange={e=>void saveInterface({action:'shake',enabled:e.target.checked})}/>受击时镜头轻微震动</label>
      <label className="row">
        界面缩放{' '}
        <select
          value={prefs.scale}
          onChange={(e) => void saveInterface({ action: 'display', scale: Number(e.target.value), fade: prefs.fade })}
        >
          {[0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5].map((s) => (
            <option key={s} value={s}>
              {Math.round(s * 100)}%
            </option>
          ))}
        </select>
      </label>
      <label>
        <input
          type="checkbox"
          checked={prefs.fade}
          onChange={(e) => void saveInterface({ action: 'display', scale: prefs.scale, fade: e.target.checked })}
        />
        失去焦点时背景半透明
      </label>
      <h4>导入与导出</h4>
      <textarea aria-label="布局文本" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="row">
        <button onClick={() => setText(JSON.stringify({ name: preset.name, layout: preset.layout }))}>导出选中方案</button>
        <button disabled={!text.trim() || prefs.presets.length >= 10} onClick={() => void importText()}>
          导入为新方案
        </button>
      </div>
    </div>
  );
}
