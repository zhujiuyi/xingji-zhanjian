import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { CorpView } from '@xj/shared/corp/types';
import { SLOT_KINDS } from '@xj/shared/formulas/fitting';
import type { ProfileView } from '@xj/shared/profile/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { putMessageReference, referenceText, splitReferences, type FittingShare, type Reference, type ReferenceKind } from '@xj/shared/social/references';
import type { ContactSearchResult } from '@xj/shared/social/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn, req } from '../../game/actions';
import type { SavedFitting } from '../fitting/fittingLogic';
import { InfoDialog, Modal } from '../inventory/widgets';
import { runGoto } from '../notify/goto';

const pack = loadConfigPack();
const map = loadStarMap();
const KINDS: Record<ReferenceKind, string> = { system: '星系', item: '物品', ship: '舰船', character: '角色', corp: '军团', fitting: '装配方案' };
const staticItems = Object.keys(pack.items).map((id) => ({ id, label: pack.names[id] ?? id }));
const staticShips = Object.keys(pack.ships).map((id) => ({ id, label: pack.names[id] ?? id }));
const systems = Object.values(map.systems).map((s) => ({ id: String(s.id), label: s.name }));

function refLabel(ref: Reference): string {
  if (ref.kind === 'system') return map.systems[Number(ref.id)]?.name ?? `${KINDS.system} #${ref.id}`;
  if (ref.kind === 'item' || ref.kind === 'ship') return pack.names[ref.id] ?? ref.id;
  return ref.kind === 'fitting' ? '共享装配方案' : `${KINDS[ref.kind]} #${ref.id}`;
}

export function ReferenceInsert({ append }: { append: (text: string) => void }) {
  const [kind, setKind] = useState<ReferenceKind>('system');
  const [search, setSearch] = useState('');
  const [remote, setRemote] = useState<{ id: string; label: string }[]>([]);
  const [fittings, setFittings] = useState<SavedFitting[]>([]);
  useEffect(() => {
    if (kind !== 'fitting') return;
    void conn.request(MsgType.FittingsQuery).then((r) => { if (r.ok) setFittings((r.payload as { fittings: SavedFitting[] }).fittings); });
  }, [kind]);
  const source = kind === 'system' ? systems : kind === 'item' ? staticItems : kind === 'ship' ? staticShips
    : kind === 'fitting' ? fittings.map((f) => ({ id: String(f.id), label: f.name })) : remote;
  const term = search.toLowerCase().trim();
  const candidates = source.filter((candidate) => !term || `${candidate.id} ${candidate.label}`.toLowerCase().includes(term)).slice(0, 8);
  return <details className="comms-reference-picker">
    <summary>插入引用</summary>
    <div className="comms-row comms-wrap">
      <select aria-label="引用类型" value={kind} onChange={(e) => { setKind(e.target.value as ReferenceKind); setSearch(''); setRemote([]); }}>
        {Object.entries(KINDS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <input aria-label="搜索引用对象" value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }} />
      {(kind === 'corp' || kind === 'character') && <button type="button" disabled={!term} onClick={async () => {
        const r = await req(MsgType.ContactSearch, { name: search });
        if (r.ok) setRemote((r.payload as ContactSearchResult).results.filter((p) => p.targetType === kind).map((p) => ({ id: String(p.targetId), label: p.name })));
      }}>搜索</button>}
    </div>
    <div className="comms-row comms-wrap">
      {candidates.map((candidate) => <button type="button" key={candidate.id} draggable={kind !== 'fitting'}
        onDragStart={(e) => putMessageReference(e.dataTransfer, { kind, id: candidate.id })} onClick={async () => {
          if (kind !== 'fitting') { append(referenceText({ kind, id: candidate.id })); return; }
          const r = await req(MsgType.FittingShare, { fittingId: Number(candidate.id) });
          if (r.ok) append(referenceText({ kind, id: (r.payload as { token: string }).token }));
        }}>{candidate.label}</button>)}
    </div>
  </details>;
}

type Detail = { kind: 'item'; typeKey: string } | { kind: 'other'; title: string; lines: string[] };

export function MessageText({ text }: { text: string }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const open = async (ref: Reference) => {
    if (ref.kind === 'system') { if (map.systems[Number(ref.id)]) runGoto(`system:${ref.id}`); return; }
    if (ref.kind === 'item' || ref.kind === 'ship') {
      if (pack.items[ref.id] || pack.ships[ref.id]) setDetail({ kind: 'item', typeKey: ref.id });
      return;
    }
    if (ref.kind === 'character') {
      const r = await req(MsgType.ProfileQuery, { character: Number(ref.id) });
      if (r.ok) {
        const p = r.payload as ProfileView;
        setDetail({ kind: 'other', title: p.name, lines: [p.loyaltyName, p.rankName, p.corp, p.title].filter((v): v is string => !!v) });
      }
    } else if (ref.kind === 'corp') {
      const r = await req(MsgType.CorpQuery, { kind: 'info', corpId: Number(ref.id) });
      if (r.ok) {
        const c = r.payload as CorpView;
        setDetail({ kind: 'other', title: `[${c.ticker}] ${c.name}`, lines: [`军团长 ${c.leaderName}`, `${c.memberCount} 名成员`, c.description] });
      }
    } else {
      const r = await req(MsgType.FittingShareQuery, { token: ref.id });
      if (r.ok) {
        const f = r.payload as FittingShare;
        const lines = SLOT_KINDS.flatMap((kind) => f.slots[kind].flatMap((typeKey) => typeKey ? [pack.names[typeKey] ?? typeKey] : []));
        setDetail({ kind: 'other', title: f.name, lines: [pack.names[f.shipType] ?? f.shipType, ...lines] });
      }
    }
  };
  return <>
    {splitReferences(text).map((part, i) => typeof part === 'string' ? <span key={i}>{part}</span> :
      <button type="button" className="comms-link" key={i} data-acquire={part.kind==='item'||part.kind==='ship'?part.id:undefined}
        onClick={() => void open(part)}>{refLabel(part)}</button>)}
    {detail?.kind === 'item' && <InfoDialog typeKey={detail.typeKey} onClose={() => setDetail(null)} />}
    {detail?.kind === 'other' && <Modal onCancel={() => setDetail(null)}>
      <h3>{detail.title}</h3>{detail.lines.map((line, i) => <div key={i}>{line}</div>)}
      <button onClick={() => setDetail(null)}>关闭</button>
    </Modal>}
  </>;
}
