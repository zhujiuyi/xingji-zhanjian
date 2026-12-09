import { useEffect, useMemo, useState } from 'react';
import type { ColonyScanView } from '@xj/shared/colony/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import type { PlanetTerritoryInfo } from '@xj/shared/territory/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { ConfirmDialog } from '../inventory/widgets';
import { ExtractionTab, FacilitiesTab, OrbitalTab, StationProcessPanel, StorageTab, colonyEdit } from './ColonyParts';
import { colonyBonusOf, colonyErrorText, concentrationMaps, establishBlocked, fmtPct, planetEntries, refreshColonies, useColonies, type PlanetEntry } from './colonyState';
import { isPlayerStationId, stationHasIndustry } from './industryState';
import './colony.css';

const pack = loadConfigPack();
const map = loadStarMap();

type Sub = 'facilities' | 'extraction' | 'storage' | 'orbital';
const SUBS: { key: Sub; label: string }[] = [
  { key: 'facilities', label: '指挥中心与设施' },
  { key: 'extraction', label: '浓度图与开采' },
  { key: 'storage', label: '仓储与发射台' },
  { key: 'orbital', label: '轨道货站' },
];

/** 选中的星球：'station' = NPC 空间站行星加工 */
type Selected = number | 'station' | null;

/**
 * 殖民地页签（M5 任务 16；《经济与产业设计》1.6、2.5，工程决定 11）。
 * 左：星球列表（本人的殖民地 n / 上限，当前星系里的其他星球）和“空间站行星加工”；
 * 右：选中星球的殖民地，分四个子页签：指挥中心与设施（含加工设置）、浓度图与开采（ColonyScan 484）、仓储与发射台（转运和出口税预览 485）、轨道货站（486、487）。
 * 数据：ColonyQuery 482（打开时、DataChanged {colony} 时）+ ColonyUpdate 242 推送合并。
 */
export function ColonyPanel(props: { planetId: number | null; onPreselectUsed: () => void }) {
  const ver = useUi((s) => s.dataVersion.colony);
  const loc = useUi((s) => s.location);
  const list = useColonies((s) => s.list);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<Selected>(null);
  const systemId = loc?.systemId ?? null;
  const stationId = loc?.stationId ?? null;

  useEffect(() => {
    void refreshColonies(pack).then((e) => e && setError(e));
  }, [ver]);
  // 窗口意图：选中这颗星球
  useEffect(() => {
    if (props.planetId == null) return;
    setPick(props.planetId);
    props.onPreselectUsed();
  }, [props.planetId]);

  const entries = useMemo(() => planetEntries(pack, map, list?.colonies ?? [], systemId), [list, systemId]);
  const extra = typeof pick === 'number' && !entries.some((e) => e.planetId === pick) ? planetEntries(pack, map, [], map.planets[pick]?.systemId ?? null).find((e) => e.planetId === pick) : undefined;
  const sel: PlanetEntry | null = pick === 'station' ? null : (entries.find((e) => e.planetId === pick) ?? extra ?? (pick == null ? (entries[0] ?? null) : null));
  const count = list?.colonies.length ?? 0;
  const max = list?.max ?? 1;
  const canProcess =
    stationId == null ? '需要停靠在有工业服务的 NPC 空间站' : isPlayerStationId(stationId) || !stationHasIndustry(pack, map, stationId) ? '这座空间站没有行星加工服务（只在有工业服务的 NPC 空间站开放）' : null;
  const mine = entries.filter((e) => e.colony);
  const local = entries.filter((e) => !e.colony);

  const row = (e: PlanetEntry) => (
    <div key={e.planetId} className={`col-planet${sel?.planetId === e.planetId ? ' sel' : ''}`} onClick={() => setPick(e.planetId)}>
      <div className="nm">{e.name}</div>
      <div className="sub">
        {e.typeName}
        {e.colony ? ` · 指挥中心 ${e.colony.commandLevel} 级` : !e.resources.length ? ' · 不能建殖民地' : ''}
        {!e.here && ` · ${e.systemName}`}
      </div>
    </div>
  );

  return (
    <div className="ind-main">
      <div className="col-left">
        <div className="ind-head">
          <span>我的殖民地</span>
          <span className={`mono${count >= max ? ' warn' : ''}`}>
            {count} / {max}
          </span>
        </div>
        <div className="ind-scroll">
          {error && !list && <div className="ind-msg">{error}</div>}
          {!list && !error && <div className="ind-msg">读取中…</div>}
          {list && !mine.length && <div className="ind-msg">还没有殖民地。选当前星系的一颗星球建立。</div>}
          {mine.map(row)}
          <div className="col-group">本星系星球{loc ? ` · ${loc.systemName}` : ''}</div>
          {!local.length && <div className="ind-msg">{systemId == null ? '不在任何星系。' : '本星系没有其他星球。'}</div>}
          {local.map(row)}
        </div>
        <div className={`col-planet col-station${pick === 'station' ? ' sel' : ''}`} onClick={() => setPick('station')}>
          <div className="nm">空间站行星加工</div>
          <div className="sub">{canProcess ? '需停靠有工业服务的 NPC 空间站' : '本站可用'}</div>
        </div>
      </div>
      <div className="col-right">
        {pick === 'station' ? (
          <StationProcessPanel list={list} canProcess={canProcess} />
        ) : sel ? (
          <PlanetDetail key={sel.planetId} entry={sel} count={count} max={max} />
        ) : (
          <div className="ind-msg">选一颗星球。</div>
        )}
      </div>
    </div>
  );
}

function PlanetDetail(props: { entry: PlanetEntry; count: number; max: number }) {
  const e = props.entry;
  const c = e.colony;
  const ver = useUi((s) => s.dataVersion.colony);
  const [sub, setSub] = useState<Sub>(c ? 'facilities' : 'extraction');
  const [scan, setScan] = useState<{ view: ColonyScanView | null; error: string | null } | null>(null);
  const [indLevel, setIndLevel] = useState(0);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);

  // 浓度图（ColonyScan：人在该星系才能看）
  useEffect(() => {
    if (!e.resources.length) return setScan({ view: null, error: '遗迹星球没有可开采的原料，不能建殖民地。' });
    if (!e.here) return setScan({ view: null, error: '不在这颗星球所在的星系，看不到浓度图（停靠或飞到该星系后可见）。' });
    let live = true;
    void conn.request(MsgType.ColonyScan, { planetId: e.planetId }).then((r) => {
      if (live) setScan(r.ok ? { view: r.payload as ColonyScanView, error: null } : { view: null, error: colonyErrorText(pack, r.code, r.params) });
    });
    return () => {
      live = false;
    };
  }, [e.planetId, e.here, ver]);
  // 本星球产业开发等级（开采产量加成，拍板 5）
  useEffect(() => {
    let live = true;
    void conn.request(MsgType.PlanetInfoQuery, { planetId: e.planetId }).then((r) => {
      if (live && r.ok) setIndLevel((r.payload as PlanetTerritoryInfo).levels?.ind ?? 0);
    });
    return () => {
      live = false;
    };
  }, [e.planetId]);

  const maps = scan?.view ? concentrationMaps(pack, scan.view, c) : null;
  const bonus = colonyBonusOf(pack, indLevel);
  const why = establishBlocked(e, props.count, props.max);
  const establish = async () => {
    if (busy || why) return;
    setBusy(true);
    const res = await colonyEdit({ op: 'establish', planetId: e.planetId }, `已在 ${e.name} 建立殖民地`);
    setBusy(false);
    if (res?.colony) setSub('facilities');
  };

  return (
    <div className="ind-col">
      <div className="ind-head">
        <span>
          {e.name} <span className="sub">{e.typeName} · {e.systemName}</span>
        </span>
        <span className="sub">
          {c ? `出口税 ${fmtPct(c.exportTaxRate, 1)} · ` : ''}产业开发 {indLevel} 级（开采 +{fmtPct(bonus)}）
        </span>
        {c ? (
          <button disabled={busy} onClick={() => setAsk(true)}>
            放弃殖民地
          </button>
        ) : (
          <button className="active" disabled={!!why || busy} title={why ?? ''} onClick={() => void establish()}>
            建立殖民地
          </button>
        )}
      </div>
      {!c && (
        <div className="col-banner">
          {why ? `不能建立：${why}。` : '建立后获得 1 级指挥中心（4 个槽位，免费）；再建开采头、加工厂、仓储和发射台。领主可能限制准入。'}
          {e.resources.length > 0 && ` 可开采：${e.resources.map((k) => pack.names[k] ?? k).join('、')}。`}
        </div>
      )}
      <div className="tabs col-subtabs">
        {SUBS.map((s) => {
          const off = !c && s.key !== 'extraction' && s.key !== 'orbital';
          return (
            <button key={s.key} className={sub === s.key ? 'active' : ''} disabled={off} title={off ? '先建立殖民地' : ''} onClick={() => !off && setSub(s.key)}>
              {s.label}
            </button>
          );
        })}
      </div>
      <div className="col-body">
        {sub === 'facilities' && c ? (
          <FacilitiesTab colony={c} />
        ) : sub === 'storage' && c ? (
          <StorageTab colony={c} />
        ) : sub === 'orbital' ? (
          <OrbitalTab planetId={e.planetId} colony={c} here={e.here} />
        ) : (
          <ExtractionTab colony={c} maps={maps} mapError={scan?.error ?? null} resources={e.resources} industryBonus={bonus} />
        )}
      </div>
      {ask && c && (
        <ConfirmDialog
          title="放弃殖民地"
          text={`放弃 ${e.name} 的殖民地？全部设施拆除，仓储和发射台里的货物销毁，建造费不退还（轨道货站里的货物保留）。`}
          okText="放弃"
          danger
          onOk={() => void colonyEdit({ op: 'abandon', colonyId: c.id }, `已放弃 ${e.name} 的殖民地`)}
          onCancel={() => setAsk(false)}
        />
      )}
    </div>
  );
}
