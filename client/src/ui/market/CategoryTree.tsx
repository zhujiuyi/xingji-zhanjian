import { useEffect, useMemo, useState } from 'react';
import { ItemIcon } from '../inventory/widgets';
import { categoryTree, type MarketItem } from './marketState';

/**
 * 市场左栏（25%）：搜索（名称、拼音首字母）+ 分类树（收藏、矿石、矿物、材料、舰船、模块、蓝图）。
 * 搜索时展开全部命中的分类；右键或点星标切换收藏（存本地）。
 */
export function CategoryTree(props: {
  items: MarketItem[];
  selected: string | null;
  favorites: string[];
  onSelect: (typeKey: string) => void;
  onToggleFavorite: (typeKey: string) => void;
}) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<Set<string>>(() => new Set(['favorites']));
  const groups = useMemo(() => categoryTree(props.items, q, props.favorites), [props.items, q, props.favorites]);
  const selectedCat = props.items.find((i) => i.typeKey === props.selected)?.category;
  const searching = q.trim() !== '';
  // 选中的物品（例如从物品右键带进来）所在分类自动展开
  useEffect(() => {
    if (selectedCat) setOpen((s) => (s.has(selectedCat) ? s : new Set([...s, selectedCat])));
  }, [props.selected]);
  const toggle = (k: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  return (
    <div className="mkt-tree">
      <input className="mkt-search" placeholder="搜索物品（名称或拼音首字母）" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="mkt-tree-body">
        {groups.map((g) => {
          const expanded = searching || open.has(g.key);
          return (
            <div key={g.key}>
              <div
                className="mkt-cat"
                onClick={() => toggle(g.key)}
              >
                <span className="tw">{expanded ? '▾' : '▸'}</span>
                {g.label}
                <span className="cnt">{g.items.length}</span>
              </div>
              {expanded &&
                g.items.map((it) => {
                  const fav = props.favorites.includes(it.typeKey);
                  return (
                    <div
                      key={`${g.key}:${it.typeKey}`}
                      className={`mkt-leaf${it.typeKey === props.selected ? ' sel' : ''}`}
                      onClick={() => props.onSelect(it.typeKey)}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        props.onToggleFavorite(it.typeKey);
                      }}
                      title={`${it.name}（右键${fav ? '取消' : '加入'}收藏）`}
                    >
                      <ItemIcon typeKey={it.typeKey} size={20} />
                      <span className="nm">{it.name}</span>
                      <span
                        className={`star${fav ? ' on' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onToggleFavorite(it.typeKey);
                        }}
                      >
                        {fav ? '★' : '☆'}
                      </span>
                    </div>
                  );
                })}
            </div>
          );
        })}
        {searching && groups.length === 0 && <div className="mkt-msg">没有找到“{q}”</div>}
      </div>
    </div>
  );
}
