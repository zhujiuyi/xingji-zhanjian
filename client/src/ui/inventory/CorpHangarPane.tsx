import { useEffect, useState } from 'react';
import type { ItemView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { CorpHangarItem, HangarDivision, MyCorpView } from '@xj/shared/corp/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';

const pack = loadConfigPack();

/** 军团仓库按分区分组（分区号升序，组内按物品名） */
export function groupCorpHangar(items: CorpHangarItem[], nameOf: (k: string) => string): { division: number; items: CorpHangarItem[] }[] {
  const m = new Map<number, CorpHangarItem[]>();
  for (const it of items) {
    if (!m.has(it.division)) m.set(it.division, []);
    m.get(it.division)!.push(it);
  }
  return [...m.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([division, list]) => ({ division, items: list.sort((a, b) => nameOf(a.typeKey).localeCompare(nameOf(b.typeKey), 'zh-CN')) }));
}

/** 只有个人机库里未绑定的物品能存进军团仓库 */
export const depositable = (items: ItemView[], fromKind: string): ItemView[] => (fromKind === 'hangar' ? items.filter((i) => !i.bound) : []);

/** 把物品存入军团仓库（服务器要求物品在本站个人机库） */
export async function depositToCorp(items: ItemView[], division: number): Promise<number> {
  let ok = 0;
  for (const it of items) if ((await act.req(MsgType.CorpHangarMove, { itemId: it.id, quantity: it.quantity, to: 'corp', division })).ok) ok++;
  return ok;
}

/** 仓库窗口右侧的“军团仓库”视图（M4 CorpHangarMove / CorpQuery hangar）：按分区列出，可取到个人机库；把个人机库物品拖到左侧节点即存入。 */
export function CorpHangarPane(p: { division: number; setDivision: (d: number) => void }) {
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const ver = useUi((s) => s.dataVersion.corp + s.dataVersion.inventory);
  const [corp, setCorp] = useState<MyCorpView | null>(null);
  const [items, setItems] = useState<CorpHangarItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    void act.conn.request(MsgType.CorpQuery, { kind: 'mine' }).then((r) => r.ok && setCorp(r.payload as MyCorpView));
    if (stationId == null) return;
    void act.conn.request(MsgType.CorpQuery, { kind: 'hangar', stationId }).then((r) => {
      if (r.ok) {
        setItems(r.payload as CorpHangarItem[]);
        setErr(null);
      } else setErr('读取军团仓库失败（本站可能没有军团办公室）');
    });
  }, [stationId, ver]);
  if (stationId == null) return <div className="inv-msg">需要停靠在空间站才能使用军团仓库</div>;
  if (corp && !corp.corp) return <div className="inv-msg">你还没有加入军团</div>;
  if (err) return <div className="inv-msg">{err}</div>;
  if (!corp || !items) return <div className="inv-msg">读取中…</div>;
  const divs = corp.corp!.hangarDivisions;
  const divName = (d: number) => divs.find((x) => x.division === d)?.name ?? `分区 ${d}`;
  const nameOf = (k: string) => pack.names[k] ?? k;
  const groups = groupCorpHangar(items, nameOf);
  return (
    <div style={{ padding: 8 }}>
      <div style={{ color: 'var(--text2)', marginBottom: 6 }}>
        把个人机库的物品拖到左侧“军团仓库”节点即存入
        <select value={p.division} onChange={(e) => p.setDivision(Number(e.target.value))} style={{ marginLeft: 6 }}>
          {divs.map((d) => (
            <option key={d.division} value={d.division}>
              {d.division}. {d.name}
            </option>
          ))}
        </select>
      </div>
      {!groups.length && <div className="inv-msg">这里的军团仓库是空的（或你没有查看权限）。</div>}
      {groups.map((g) => (
        <div key={g.division}>
          <div style={{ fontWeight: 600, margin: '6px 0 2px' }}>{divName(g.division)}</div>
          {g.items.map((it) => (
            <div key={it.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '2px 0' }}>
              <span data-acquire={it.typeKey} style={{ flex: 1 }}>{nameOf(it.typeKey)}</span>
              <span className="mono">{it.quantity.toLocaleString('zh-CN')}</span>
              <button
                disabled={!corp.myPermissions.includes(`hangar.take.${it.division as HangarDivision}` as never)}
                title="需要该分区的取出权限"
                onClick={() => void act.req(MsgType.CorpHangarMove, { itemId: it.id, quantity: it.quantity, to: 'hangar' })}
              >
                取到个人机库
              </button>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
