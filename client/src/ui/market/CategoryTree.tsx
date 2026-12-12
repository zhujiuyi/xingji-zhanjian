import { useEffect, useMemo, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { SHIP_CLASS_NAME, SLOT_TYPE_NAME } from '../inventory/itemInfo';
import { ItemIcon } from '../inventory/widgets';
import { itemMenuAt } from '../acquisition/state';
import { categoryTree, type MarketItem } from './marketState';

const pack = loadConfigPack();
export function marketBranch(key: string) {
  const product = pack.items[key]?.blueprintOf ?? key;
  const module = pack.modules[product],
    ship = pack.ships[product];
  if (module) return SLOT_TYPE_NAME[module.slotType];
  if (ship) return SHIP_CLASS_NAME[ship.class];
  return '';
}

function branches(items: MarketItem[]) {
  const out = new Map<string, MarketItem[]>();
  for (const item of items) {
    const branch = marketBranch(item.typeKey);
    if (!out.has(branch)) out.set(branch, []);
    out.get(branch)!.push(item);
  }
  return Array.from(out.entries());
}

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
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const searching = q.trim() !== '';
  // 选中的物品（例如从物品右键带进来）所在分类自动展开
  useEffect(() => {
    if (props.selected) {
      const branch = marketBranch(props.selected);
      setFolded((prev) => {
        const next = new Set(prev);
        next.delete(String(selectedCat) + branch);
        return next;
      });
    }
    if (selectedCat) setOpen((s) => (s.has(selectedCat) ? s : new Set([...s, selectedCat])));
  }, [props.selected, selectedCat]);
  const toggle = (k: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  return (
    <div className="mkt-tree">
      <input
        className="mkt-search"
        placeholder="搜索物品（名称或拼音首字母）"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="mkt-tree-body">
        {groups.map((g) => {
          const expanded = searching || open.has(g.key);
          return (
            <div key={g.key}>
              <button type="button" aria-expanded={expanded} className="mkt-cat" onClick={() => toggle(g.key)}>
                <span className="tw">{expanded ? '▾' : '▸'}</span>
                {g.label}
                <span className="cnt">{g.items.length}</span>
              </button>
              {expanded &&
                branches(g.items).map(([title, entries]) => {
                  const id = g.key + title,
                    shown = searching || !title || !folded.has(id);
                  return (
                    <div className="mkt-branch" key={id}>
                      {title && (
                        <button
                          type="button"
                          aria-expanded={shown}
                          onClick={() =>
                            setFolded((prev) => {
                              const next = new Set(prev);
                              if (next.has(id)) next.delete(id);
                              else next.add(id);
                              return next;
                            })
                          }
                        >
                          <span>{shown ? '−' : '+'}</span>
                          {title}
                          <small>{entries.length}</small>
                        </button>
                      )}
                      {shown &&
                        entries.map((it) => {
                          const fav = props.favorites.includes(it.typeKey);
                          return (
                            <div
                              key={`${g.key}:${it.typeKey}`}
                              className={`mkt-leaf${it.typeKey === props.selected ? ' sel' : ''}`}
                              onClick={() => props.onSelect(it.typeKey)}
                              onContextMenu={(e) => itemMenuAt(e,it.typeKey,[{
                                label: fav ? '取消收藏' : '加入收藏', group: 2, run: () => props.onToggleFavorite(it.typeKey)
                              }])}
                              title={`${it.name}（右键查看获取途径、信息或收藏）`}
                            >
                              <ItemIcon typeKey={it.typeKey} size={28} />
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
            </div>
          );
        })}
        {searching && groups.length === 0 && <div className="mkt-msg">没有找到“{q}”</div>}
      </div>
    </div>
  );
}
