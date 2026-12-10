import { useState } from 'react';
import {
  COLUMN_NAMES,
  RELATION_COLORS,
  defaultOverview,
  type OverviewColumn,
  type OverviewFilter,
  type OverviewOptions,
} from '@xj/shared/settings/interface';
import { saveInterface } from '../../game/interfaceSettings';
import { useDesktop } from '../../state/desktop';
import { loadConfigPack } from '@xj/shared/config/pack';

const kinds: Record<string, string> = {
  ship: '舰船',
  celestial: '天体',
  stargate: '星门',
  station: '空间站',
  planet: '星球',
  asteroid: '资源点',
  structure: '建筑',
  drone: '无人机',
  wreck: '残骸货柜',
  beacon: '信标',
  bookmark: '书签',
};
const relations: Record<string, string> = {
  self: '自己',
  own: '我方 NPC',
  group: '编队',
  corp: '军团',
  allied: '同盟或同势力',
  friendly: '友好',
  neutral: '中立',
  hostile: '敌对',
  war: '交战',
  illegal: '可自由攻击',
  attacking: '攻击我',
};
export const saveOverview = (overview: OverviewOptions) => saveInterface({ action: 'overview', overview });
export function OverviewPanel() {
  const current = useDesktop((s) => s.prefs.overview);
  const prefs = useDesktop((s) => s.prefs);
  const [draft, setDraft] = useState<OverviewOptions>(() => structuredClone(current));
  const [id, setId] = useState(current.tabs[0].id);
  const [result, setResult] = useState('');
  const tab = draft.tabs.find((t) => t.id === id) ?? draft.tabs[0];
  const change = (p: Partial<OverviewFilter>) => {
    setResult('');
    setDraft({ ...draft, tabs: draft.tabs.map((t) => (t.id === tab.id ? { ...t, ...p } : t)) });
  };
  const checks = (key: 'kinds' | 'standings' | 'classes', options: Record<string, string>) =>
    Object.entries(options).map(([k, label]) => (
      <label key={k}>
        <input
          type="checkbox"
          checked={tab[key].includes(k)}
          onChange={(e) => change({ [key]: e.target.checked ? [...tab[key], k] : tab[key].filter((x) => x !== k) })}
        />
        {label}{' '}
      </label>
    ));
  const classes = Object.fromEntries([...new Set(Object.values(loadConfigPack().ships).map((s) => s.class))].map((k) => [k, k]));
  const moveColumn = (from: number, to: number) => {
    const cols = [...draft.columns];
    cols.splice(to, 0, cols.splice(from, 1)[0]);
    setDraft({ ...draft, columns: cols });
  };
  return (
    <div className="interface-options">
      <h4>总览页签（{draft.tabs.length}/8）</h4>
      <div className="row">
        <select aria-label="总览页签" value={tab.id} onChange={(e) => setId(e.target.value)}>
          {draft.tabs.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <button
          disabled={draft.tabs.length >= 8}
          onClick={() => {
            const id = crypto.randomUUID();
            setDraft({ ...draft, tabs: [...draft.tabs, { id, name: '新页签', mode: 'custom', kinds: [], standings: [], classes: [] }] });
            setId(id);
          }}
        >
          新增
        </button>
        <button disabled={draft.tabs.length === 1} onClick={() => setDraft({ ...draft, tabs: draft.tabs.filter((t) => t.id !== tab.id) })}>
          移除
        </button>
      </div>
      <label>
        名称 <input maxLength={40} value={tab.name} onChange={(e) => change({ name: e.target.value })} />
      </label>
      <label>
        {' '}
        最远距离（km）{' '}
        <input
          type="number"
          min={1}
          placeholder="不限"
          value={tab.maxKm ?? ''}
          onChange={(e) => change({ maxKm: e.target.value ? Number(e.target.value) : undefined })}
        />
      </label>
      <p>对象类型（留空表示全部）</p>
      {checks('kinds', kinds)}
      <p>关系</p>
      {checks('standings', relations)}
      <details>
        <summary>舰级</summary>
        {checks('classes', classes)}
      </details>
      <details>
        <summary>关系颜色与色盲形状</summary>
        {Object.entries(relations).map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              type="color"
              value={prefs.colors?.[key] ?? RELATION_COLORS[key]}
              onChange={(e) =>
                void saveInterface({ action: 'colors', colors: { ...prefs.colors, [key]: e.target.value }, shapes: !!prefs.shapes })
              }
            />
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={!!prefs.shapes}
            onChange={(e) => void saveInterface({ action: 'colors', colors: prefs.colors ?? {}, shapes: e.target.checked })}
          />
          图标附加关系形状
        </label>
      </details>
      <h4>列、顺序和宽度</h4>
      {draft.columns.map((c, i) => (
        <div
          key={c.id}
          className="row"
          draggable
          onDragStart={(e) => e.dataTransfer.setData('text/x-overview-column', String(i))}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            const n = e.dataTransfer.getData('text/x-overview-column');
            if (n) moveColumn(Number(n), i);
          }}
        >
          <label>
            <input
              type="checkbox"
              checked={c.visible}
              onChange={(e) =>
                setDraft({ ...draft, columns: draft.columns.map((v) => (v.id === c.id ? { ...v, visible: e.target.checked } : v)) })
              }
            />
            {COLUMN_NAMES[c.id]}
          </label>
          <input
            aria-label={COLUMN_NAMES[c.id] + '宽度'}
            type="number"
            min={24}
            max={500}
            value={c.width}
            onChange={(e) =>
              setDraft({ ...draft, columns: draft.columns.map((v) => (v.id === c.id ? { ...v, width: Number(e.target.value) } : v)) })
            }
          />
        </div>
      ))}
      {(['primary', 'secondary'] as const).map((key) => (
        <label key={key}>
          {' '}
          {key === 'primary' ? '主排序' : '次排序'}{' '}
          <select value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value as OverviewColumn })}>
            {Object.entries(COLUMN_NAMES).map(([k, n]) => (
              <option key={k} value={k}>
                {n}
              </option>
            ))}
          </select>
        </label>
      ))}
      <p>
        <button
          disabled={!draft.tabs.every((t) => t.name.trim()) || !draft.columns.some((c) => c.visible)}
          onClick={async () => {
            if (await saveOverview(draft)) setResult('已保存');
          }}
        >
          保存总览设置
        </button>
        <button
          onClick={() => {
            const d = defaultOverview();
            setDraft(d);
            setId(d.tabs[0].id);
            setResult('');
          }}
        >
          恢复默认
        </button>{' '}
        {result}
      </p>
    </div>
  );
}
