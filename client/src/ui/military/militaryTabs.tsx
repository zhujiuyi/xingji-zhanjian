import { useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { contributionHirePerDay } from '@xj/shared/formulas/nation';
import type { FleetInfo, FleetTactics, SquadronInfo } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { autoNavigateToStation, autoRouteAndFly } from '../../game/autoNav';
import { squadRoleMeta } from '../../command/feedback';
import { useMapUi } from '../../map/mapState';
import { useStrategic } from '../../map/strategicState';
import { iconUrl } from '../../scene/assets';
import { useUi } from '../../state/store';
import { useContainer } from '../inventory/ItemActions';
import type { MilitaryCtx } from './MilitaryWindow';
import {
  CREW_NAME,
  findNearestShipyard,
  fleetsHere,
  fmtCoins,
  FORMATION_DESC,
  FORMATION_NAME,
  hasShipyard,
  hirePreview,
  ordersText,
  PRIORITY_NAME,
  shipName,
  shipsOf,
  STANCE_DESC,
  STANCE_NAME,
  STAT_NAME,
  STATUS_NAME,
  stationName,
  systemName,
  tacticSlots,
  traitName,
  whereText,
} from './militaryLogic';

const pack = loadConfigPack();

/** 发请求，成功后刷新并（可选）提示。 */
async function run(ctx: MilitaryCtx, type: MsgType, payload: unknown, okText?: string): Promise<boolean> {
  const r = await act.req(type, payload);
  if (r.ok) {
    if (okText) useUi.getState().toast(okText, 'info');
    ctx.reload();
  }
  return r.ok;
}

/** 打开战略星图并自动选中并定位该舰队，打通“管理 → 出征”一键闭环。 */
function dispatchInStrategicMap(f: FleetInfo): void {
  useStrategic.getState().set({ selected: [f.id], pending: null, patrol: [], preview: null });
  useMapUi.getState().set({ selected: f.systemId });
  const ui = useUi.getState();
  ui.set({ windows: { ...ui.windows, military: false, map: 'strategic' } });
  ui.toast(`已在战略星图选中「${f.name}」，点击底部指令或右键任意星系即可出征`, 'info');
}

// —— 舰队司令部 ——

export function FleetsTab({ ctx }: { ctx: MilitaryCtx }) {
  const { data } = ctx;
  const loc = useUi((s) => s.location);
  const nearestYard = findNearestShipyard(loc?.systemId);
  const sel = data.fleets.find((f) => f.id === ctx.selectedFleet) ?? data.fleets[0] ?? null;

  if (!data.fleets.length) {
    return (
      <div className="mil-onboard">
        <div className="mil-onboard-title">组建你的第一支星际舰队（3 步轻松上手）</div>
        <div className="mil-steps">
          <div className="mil-step-card">
            <span className="mil-step-num">01</span>
            <b>停靠船坞募兵</b>
            <p>前往任意带「工业」服务的非万象 NPC 空间站，在船坞雇佣护卫、驱逐或主力舰组成编队。</p>
          </div>
          <div className="mil-step-card">
            <span className="mil-step-num">02</span>
            <b>指派指挥官与战术</b>
            <p>为舰队配指挥官解锁齐射/护盾聚合等战术技能，一键设定交战姿态与阵型。</p>
          </div>
          <div className="mil-step-card">
            <span className="mil-step-num">03</span>
            <b>星图出征与实时 RTS 指挥</b>
            <p>在战略星图右键任意星系派兵出征；接战时按 Tab 切入 3D 指挥视角直接框选调兵！</p>
          </div>
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <button className="primary" onClick={() => ctx.goTab('hire')}>
            前往船坞雇佣
          </button>
          {!hasShipyard(ctx.stationId) && nearestYard && (
            <button
              type="button"
              onClick={() => void autoNavigateToStation(nearestYard.stationId, nearestYard.stationName)}
            >
              🚀 一键导航去最近船坞：{nearestYard.stationName}（{nearestYard.hops} 跳）
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mil-split">
      <div className="mil-list">
        <div className="mil-list-head">
          <span>现役舰队 ({data.fleets.length})</span>
          <button type="button" onClick={() => ctx.goTab('hire')}>+ 募兵</button>
        </div>
        <div className="mil-fleet-cards">
          {data.fleets.map((f) => {
            const cmd = data.commanders.find((c) => c.id === f.commanderId);
            const supplyPct = Math.round(f.supply * 100);
            return (
              <div key={f.id} className={`mil-fleet-card${sel?.id === f.id ? ' sel' : ''}`} onClick={() => ctx.selectFleet(f.id)}>
                <div className="mil-fc-row1">
                  <b className="mil-fc-name">{f.name}</b>
                  <span className={`mil-badge st-${f.status}`}>{STATUS_NAME[f.status]}</span>
                </div>
                <div className="mil-fc-row2">
                  <span className="mono">{shipsOf(f)} 艘 · {f.squadrons.length} 队</span>
                  <span className="dim">{whereText(f)}</span>
                </div>
                <div className="mil-fc-row3">
                  <span className="dim">{cmd ? `★ ${cmd.name} Lv.${cmd.level}` : '无指挥官'}</span>
                  <span className="mono dim">补给 {supplyPct}%</span>
                </div>
                <div className="mil-fc-supply">
                  <div style={{ width: `${supplyPct}%`, background: supplyPct > 50 ? 'var(--ok)' : supplyPct > 20 ? 'var(--warn)' : 'var(--danger)' }} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {sel && <FleetDetail key={sel.id} ctx={ctx} f={sel} />}
    </div>
  );
}

/** 单支中队独立行：修复多行共用调动目标/数量的问题，增加舰船图标与血条可视化。 */
function SquadronRow({
  ctx,
  f,
  s,
  others,
  busy,
}: {
  ctx: MilitaryCtx;
  f: FleetInfo;
  s: SquadronInfo;
  others: FleetInfo[];
  busy: boolean;
}) {
  const [moveTo, setMoveTo] = useState<number | ''>('');
  const [moveN, setMoveN] = useState(1);
  const role = squadRoleMeta(s.typeKey);
  const shipIcon = iconUrl(pack.ships[s.typeKey]?.model ?? s.typeKey);
  const hpPct = Math.round(s.hp * 100);
  const crewLabel = s.crewMix
    ? (Object.keys(CREW_NAME) as (keyof typeof CREW_NAME)[])
        .filter((grade) => s.crewMix?.[grade])
        .map((grade) => `${CREW_NAME[grade]}×${s.crewMix?.[grade]}`)
        .join(' / ')
    : CREW_NAME[s.crewGrade];

  return (
    <div className="mil-sq-card">
      <div className="mil-sq-main">
        <div className="mil-sq-ico">
          {shipIcon ? <img src={shipIcon} alt="" width={30} height={30} /> : <span style={{ color: role.color }}>{role.glyph}</span>}
        </div>
        <div className="mil-sq-meta">
          <div className="mil-sq-title">
            <span className="mil-role-pill" style={{ color: role.color }}>{role.glyph} {role.label}</span>
            <b data-acquire={s.typeKey}>{shipName(s.typeKey)}</b>
            <span className="mono mil-sq-cnt">× {s.count}</span>
          </div>
          <div className="mil-sq-sub">
            <span className="dim">船员：{crewLabel}</span>
            <span className="mono">完好 {hpPct}%</span>
          </div>
          <div className="mil-sq-hp">
            <div style={{ width: `${hpPct}%`, background: hpPct > 60 ? 'var(--ok)' : hpPct > 30 ? 'var(--warn)' : 'var(--danger)' }} />
          </div>
        </div>
      </div>
      <div className="mil-sq-ops">
        <select value={moveTo} onChange={(e) => setMoveTo(e.target.value === '' ? '' : Number(e.target.value))} disabled={busy}>
          <option value="">分编/调动到…</option>
          <option value={-1}>+ 拆分为新舰队</option>
          {others.map((o) => (
            <option key={o.id} value={o.id}>
              并入：{o.name}
            </option>
          ))}
        </select>
        <input
          type="number"
          min={1}
          max={s.count}
          value={moveN}
          onChange={(e) => setMoveN(Math.max(1, Math.min(s.count, Math.floor(Number(e.target.value) || 1))))}
          style={{ width: 48 }}
          disabled={busy}
        />
        <button
          disabled={busy || moveTo === ''}
          onClick={() =>
            moveTo === -1
              ? run(ctx, MsgType.FleetOrganize, { op: 'newFleet', fromSquadronId: s.id, count: moveN, name: `${f.name}·分队` }, '已拆分出新舰队')
              : run(ctx, MsgType.FleetOrganize, { op: 'moveShips', fromSquadronId: s.id, toFleetId: moveTo, count: moveN }, '舰船已调动')
          }
        >
          调动
        </button>
        <button
          disabled={busy}
          title="解雇 1 艘（不退当日租金）"
          onClick={() => confirm(`解雇 1 艘${shipName(s.typeKey)}？不退租金。`) && run(ctx, MsgType.FleetDismiss, { fleetId: f.id, squadronId: s.id, count: 1 })}
        >
          -1
        </button>
      </div>
    </div>
  );
}

function FleetDetail({ ctx, f }: { ctx: MilitaryCtx; f: FleetInfo }) {
  const [name, setName] = useState(f.name);
  const loc = useUi((s) => s.location);
  const others = ctx.data.fleets.filter((x) => x.id !== f.id && x.systemId === f.systemId && x.stationId === f.stationId);
  const cmd = ctx.data.commanders.find((c) => c.id === f.commanderId);
  const busy = f.status === 'combat' || f.status === 'marching';
  const sameSystem = loc?.systemId === f.systemId;
  const tactics = (t: Partial<FleetTactics>) => run(ctx, MsgType.FleetTactics, { fleetId: f.id, tactics: t });

  const enterRealtime = async () => {
    if (loc?.stationId != null) {
      if (loc.stationCommandAvailable) {
        const r = await act.setStationCommand(true);
        if (r.ok) useUi.getState().set({ windows: { ...useUi.getState().windows, military: false } });
      } else {
        useUi.getState().toast('当前空间站无驻站指挥终端，请离站至本星系太空后按 Tab 指挥', 'info');
      }
      return;
    }
    if (!sameSystem) {
      useUi.getState().toast(`你当前不在「${systemName(f.systemId)}」，请先飞往该星系或在战略星图遥控指挥`, 'info');
      return;
    }
    useUi.getState().set({ view: 'command', tactical: true, windows: { ...useUi.getState().windows, military: false } });
  };

  return (
    <div className="mil-detail">
      {/* 顶部舰队标题与三大直达调度按钮 */}
      <div className="mil-detail-bar">
        <div className="row" style={{ flex: 1 }}>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={24} style={{ width: 150, fontWeight: 600 }} />
          <button disabled={name.trim() === f.name || !name.trim()} onClick={() => run(ctx, MsgType.FleetOrganize, { op: 'rename', fleetId: f.id, name }, '舰队名称已更新')}>
            改名
          </button>
          <span className={`mil-badge st-${f.status}`}>{STATUS_NAME[f.status]}</span>
          <span className="dim">
            {whereText(f)} · 日租 {fmtCoins(f.dailyRent)} {f.rentCurrency === 'contribution' ? '点贡献' : '币'}
          </span>
        </div>
        <div className="mil-dispatch-bar">
          <button type="button" className="primary" onClick={() => dispatchInStrategicMap(f)} title="打开战略星图并选中此舰队，右键目标星系即可派兵">
            🗺 战略地图指挥
          </button>
          <button type="button" onClick={() => void enterRealtime()} title="切入 3D 实时战术指挥视角直接框选指挥该舰队">
            ⚔ 实时指挥
          </button>
          <button
            type="button"
            onClick={() =>
              f.stationId != null
                ? void autoNavigateToStation(f.stationId, stationName(f.stationId))
                : void autoRouteAndFly(f.systemId, systemName(f.systemId))
            }
            title="自动驾驶飞往该舰队所在星系/空间站汇合"
          >
            ✈ 飞往汇合
          </button>
        </div>
      </div>

      <div className="mil-status-strip">
        <span>当前指令：<b>{ordersText(f)}</b></span>
        <span>指挥权：<b>{f.currentCommander ?? cmd?.name ?? '舰载 AI'}</b></span>
        <span>补给：<b className="mono">{Math.round(f.supply * 100)}%</b></span>
      </div>

      <h4>舰队编成（{f.squadrons.length} 支中队 · 共 {shipsOf(f)} 艘）</h4>
      <div className="mil-sq-list">
        {f.squadrons.map((s) => (
          <SquadronRow key={s.id} ctx={ctx} f={f} s={s} others={others} busy={busy} />
        ))}
      </div>

      <h4>舰队指挥官</h4>
      <div className="mil-box row">
        {cmd ? (
          <span>
            <b>{cmd.name}</b> · Lv.{cmd.level} · 攻 {cmd.attack} 防 {cmd.defense} 机 {cmd.mobility} 后 {cmd.logistics} · {cmd.traits.map(traitName).join('、')} · 解锁 {tacticSlots(cmd.level)} 个战术技能
          </span>
        ) : (
          <span className="dim">未指派指挥官（指派后可解锁齐射、护盾聚合等实时战术技能）</span>
        )}
        <select
          style={{ marginLeft: 'auto' }}
          value={cmd?.id ?? ''}
          disabled={f.status === 'combat'}
          onChange={(e) => run(ctx, MsgType.CommanderAssign, { commanderId: Number(e.target.value || cmd?.id), fleetId: e.target.value ? f.id : null })}
        >
          <option value="">{cmd ? '卸任指挥官' : '指派指挥官…'}</option>
          {ctx.data.commanders.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}（Lv.{c.level}{c.fleetId != null && c.fleetId !== f.id ? ' · 调任' : ''}）
            </option>
          ))}
        </select>
      </div>

      <h4>交战策略与阵型（AI 作战与实时指挥默认行为）</h4>
      <div className="mil-tactics-grid">
        <div className="mil-tac-cell">
          <label>
            交战姿态
            <select value={f.tactics.stance} onChange={(e) => tactics({ stance: e.target.value as FleetTactics['stance'] })}>
              {Object.entries(STANCE_NAME).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <small className="dim">{STANCE_DESC[f.tactics.stance]}</small>
        </div>
        <div className="mil-tac-cell">
          <label>
            默认阵型
            <select value={f.tactics.formation} onChange={(e) => tactics({ formation: e.target.value as FleetTactics['formation'] })}>
              {Object.entries(FORMATION_NAME).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <small className="dim">{FORMATION_DESC[f.tactics.formation]}</small>
        </div>
        <div className="mil-tac-cell">
          <label>
            优先集火
            <select value={f.tactics.priority} onChange={(e) => tactics({ priority: e.target.value as FleetTactics['priority'] })}>
              {Object.entries(PRIORITY_NAME).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <small className="dim">接战时 AI 自动选择的优先目标类型</small>
        </div>
        <div className="mil-tac-cell">
          <label>
            自动撤退阈值
            <select value={f.tactics.retreatAt} onChange={(e) => tactics({ retreatAt: Number(e.target.value) })}>
              {[0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1].map((v) => <option key={v} value={v}>{v >= 1 ? '死守不退' : `战损达 ${v * 100}% 撤退`}</option>)}
            </select>
          </label>
          <small className="dim">保护主力不被全歼</small>
        </div>
      </div>

      <div className="row" style={{ marginTop: 8 }}>
        <label>
          <input type="checkbox" checked={f.autoReplenish} onChange={(e) => run(ctx, MsgType.FleetTactics, { fleetId: f.id, autoReplenish: e.target.checked })} />
          停靠船坞时按模板自动补员
        </label>
        <label>
          <input type="checkbox" checked={f.ownerOnly} onChange={(e) => run(ctx, MsgType.FleetTactics, { fleetId: f.id, ownerOnly: e.target.checked })} />
          仅本人可指挥（不参与托管）
        </label>
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        {ctx.data.templates.length > 0 && (
          <select
            value=""
            disabled={f.status !== 'docked'}
            onChange={(e) => e.target.value && run(ctx, MsgType.FleetTemplateApply, { fleetId: f.id, templateId: Number(e.target.value) }, '已按模板补齐')}
          >
            <option value="">停靠时按模板一键补齐…</option>
            {ctx.data.templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        )}
        <span style={{ flex: 1 }} />
        <button className="danger" disabled={f.status === 'combat'} onClick={() => confirm(`解雇整支「${f.name}」？不退租金。`) && run(ctx, MsgType.FleetDismiss, { fleetId: f.id }, '舰队已解雇')}>
          解雇整支舰队
        </button>
      </div>
    </div>
  );
}

// —— 船坞募兵 ——

export function HireTab({ ctx }: { ctx: MilitaryCtx }) {
  const [typeKey, setTypeKey] = useState(ctx.offers[0]?.typeKey ?? '');
  const [tierFilter, setTierFilter] = useState<'all' | 'light' | 'medium' | 'heavy'>('all');
  const [count, setCount] = useState(5);
  const [lastHired, setLastHired] = useState<FleetInfo | null>(null);
  const loc = useUi((s) => s.location);
  const nearestYard = findNearestShipyard(loc?.systemId);
  const here = fleetsHere(ctx.data, ctx.stationId);
  const [target, setTarget] = useState<number | ''>('');
  const [payWith, setPayWith] = useState<'coins' | 'contribution'>('coins');
  const [voucher, setVoucher] = useState(false);
  const hangar = useContainer(ctx.stationId == null ? null : { kind: 'hangar', stationId: ctx.stationId });
  const targetFleet = here.find((fleet) => fleet.id === target);
  const currency = targetFleet?.rentCurrency ?? (ctx.data.canHireWithContribution ? payWith : 'coins');
  const hasVoucher = target === '' && currency === 'coins' && hangar?.view?.items.some((item) => item.typeKey === 'rookie_hire_week');
  const useVoucher = !!hasVoucher && voucher;
  const offer = ctx.offers.find((o) => o.typeKey === typeKey);
  const pv = hirePreview(ctx.data, offer, count);
  const strengthBefore = targetFleet?.squadrons.reduce((sum, squadron) => sum
    + (ctx.offers.find(({ typeKey }) => typeKey === squadron.typeKey)?.strength ?? 0) * squadron.count, 0) ?? 0;
  const contributionConfig = loadConfigPack().nation;
  const contributionIncrease = contributionHirePerDay(contributionConfig, strengthBefore + count * (offer?.strength ?? 0))
    - contributionHirePerDay(contributionConfig, strengthBefore);
  const firstDayCost = useVoucher ? 0 : currency === 'contribution' ? contributionIncrease : pv.cost;

  if (!hasShipyard(ctx.stationId)) {
    return (
      <div className="mil-onboard">
        <div className="mil-onboard-title">当前位置没有可募兵的船坞</div>
        <p className="dim">募兵需要停靠在带有「工业」服务的非万象 NPC 空间站（万象星域为中立和平区，禁止部署军队）。</p>
        {nearestYard && (
          <div className="row" style={{ marginTop: 8 }}>
            <button
              type="button"
              className="primary"
              onClick={() => void autoNavigateToStation(nearestYard.stationId, nearestYard.stationName)}
            >
              🚀 一键导航去最近船坞：{nearestYard.stationName}（{nearestYard.systemName} · {nearestYard.hops} 跳）
            </button>
          </div>
        )}
      </div>
    );
  }

  const visibleOffers = ctx.offers.filter((o) => (tierFilter === 'all' ? true : squadRoleMeta(o.typeKey).tier === tierFilter));

  const quickRecruit = async (presetType: string, presetCount: number, label: string) => {
    const r = await act.req(MsgType.FleetRecruit, { typeKey: presetType, count: presetCount, fleetId: target === '' ? null : target, payWith: currency, useRookieVoucher: useVoucher });
    if (r.ok) {
      const created = r.payload as FleetInfo;
      setLastHired(created);
      useUi.getState().toast(`已快速组建「${label}」：${shipName(presetType)} × ${presetCount}`, 'info');
      ctx.selectFleet(created.id);
      ctx.reload();
    }
  };

  const lightOffer = ctx.offers.find((o) => squadRoleMeta(o.typeKey).tier === 'light');
  const medOffer = ctx.offers.find((o) => squadRoleMeta(o.typeKey).tier === 'medium');

  return (
    <div className="mil-hire-wrap">
      <div className="mil-hire-top">
        <div>
          <b>{stationName(ctx.stationId)} · 军事船坞</b>
          <span className="dim" style={{ marginLeft: 8 }}>雇佣付首日租金，舰船战损无需赔偿</span>
        </div>
        <div className="row" style={{ margin: 0 }}>
          {lightOffer && (
            <button type="button" onClick={() => void quickRecruit(lightOffer.typeKey, 5, '轻型巡逻分队')} title={`立即雇佣 ${shipName(lightOffer.typeKey)} × 5`}>
              ⚡ 一键巡逻队 ({shipName(lightOffer.typeKey)}×5)
            </button>
          )}
          {medOffer && (
            <button type="button" onClick={() => void quickRecruit(medOffer.typeKey, 3, '中型突击分队')} title={`立即雇佣 ${shipName(medOffer.typeKey)} × 3`}>
              ⚡ 一键突击队 ({shipName(medOffer.typeKey)}×3)
            </button>
          )}
        </div>
      </div>

      {lastHired && (
        <div className="mil-hire-done">
          <span>✅ 已组建舰队「{lastHired.name}」，现在即可派往战区！</span>
          <div className="row" style={{ margin: 0 }}>
            <button type="button" className="primary" onClick={() => dispatchInStrategicMap(lastHired)}>
              🗺 立即前往战略地图出征
            </button>
            <button type="button" onClick={() => { ctx.selectFleet(lastHired.id); ctx.goTab('fleets'); }}>
              查看舰队配置
            </button>
          </div>
        </div>
      )}

      <div className="mil-hire-filter">
        {(['all', 'light', 'medium', 'heavy'] as const).map((tier) => (
          <button key={tier} type="button" className={tierFilter === tier ? 'active' : ''} onClick={() => setTierFilter(tier)}>
            {tier === 'all' ? `全部舰型 (${ctx.offers.length})` : tier === 'light' ? '轻型护卫' : tier === 'medium' ? '驱逐/巡洋' : '战列/旗舰'}
          </button>
        ))}
      </div>

      <div className="mil-offer-grid">
        {visibleOffers.map((o) => {
          const role = squadRoleMeta(o.typeKey);
          const shipIcon = iconUrl(pack.ships[o.typeKey]?.model ?? o.typeKey);
          return (
            <div
              key={o.typeKey}
              data-acquire={o.typeKey}
              className={`mil-offer-card${o.typeKey === typeKey ? ' sel' : ''}`}
              onClick={() => setTypeKey(o.typeKey)}
            >
              <div className="mil-offer-ico">
                {shipIcon ? <img src={shipIcon} alt="" width={36} height={36} /> : <span style={{ color: role.color, fontSize: 18 }}>{role.glyph}</span>}
              </div>
              <div className="mil-offer-info">
                <div className="mil-offer-title">
                  <b>{shipName(o.typeKey)}</b>
                  <span className="mil-role-pill" style={{ color: role.color }}>{role.label}</span>
                </div>
                <div className="mil-offer-meta mono">
                  <span>兵力 {o.strength}</span>
                  <span>日租 {fmtCoins(o.dailyRent)} 币</span>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="mil-hire-checkout">
        <div className="row" style={{ margin: 0 }}>
          <span>数量</span>
          <div className="mil-qty-group">
            {[1, 3, 5, 10].map((n) => (
              <button key={n} type="button" className={count === n ? 'active' : ''} onClick={() => setCount(n)}>
                ×{n}
              </button>
            ))}
          </div>
          <input type="number" min={1} max={60} value={count} onChange={(e) => setCount(Math.max(1, Math.min(60, Math.floor(Number(e.target.value) || 1))))} style={{ width: 54 }} />
          <label>
            编入
            <select value={target} onChange={(e) => setTarget(e.target.value === '' ? '' : Number(e.target.value))}>
              <option value="">+ 新建独立舰队</option>
              {here.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </label>
          {target === '' && ctx.data.canHireWithContribution && (
            <label>
              支付
              <select value={payWith} onChange={(event) => setPayWith(event.target.value === 'contribution' ? 'contribution' : 'coins')}>
                <option value="coins">游戏币</option>
                <option value="contribution">可用贡献</option>
              </select>
            </label>
          )}
          {hasVoucher && (
            <label>
              <input type="checkbox" checked={voucher} onChange={(event) => setVoucher(event.target.checked)} />
              用免费券
            </label>
          )}
        </div>
        <div className="row" style={{ margin: 0, justifyContent: 'space-between' }}>
          <span>
            首日费用 <b className="mono" style={{ color: 'var(--accent)' }}>{fmtCoins(firstDayCost)}</b> {currency === 'contribution' ? '点贡献' : '币'} · 雇后 舰船 <b className="mono">{pv.ships}/{ctx.data.limits.ships}</b> · 兵力 <b className="mono">{pv.strength}/{ctx.data.limits.strength}</b>
          </span>
          <button
            className="primary"
            disabled={!!pv.blocked || !offer}
            onClick={async () => {
              const r = await act.req(MsgType.FleetRecruit, { typeKey, count, fleetId: target === '' ? null : target, payWith: currency, useRookieVoucher: useVoucher });
              if (r.ok) {
                const created = r.payload as FleetInfo;
                setLastHired(created);
                useUi.getState().toast(`已雇佣 ${shipName(typeKey)} × ${count}`, 'info');
                ctx.selectFleet(created.id);
                ctx.reload();
              }
            }}
          >
            确认雇佣 {offer ? `${shipName(offer.typeKey)} × ${count}` : ''}
          </button>
        </div>
        {pv.blocked && <div className="warn">{pv.blocked}</div>}
      </div>
    </div>
  );
}

// —— 指挥官 ——

export function CommandersTab({ ctx }: { ctx: MilitaryCtx }) {
  const { data } = ctx;
  const statCells = (c: { attack: number; defense: number; mobility: number; logistics: number }) =>
    (['attack', 'defense', 'mobility', 'logistics'] as const).map((k) => (
      <td key={k} className="mono" title={STAT_NAME[k]}>
        {c[k]}
      </td>
    ));
  const head = (
    <tr>
      <th>名字</th>
      <th>等级</th>
      <th>进攻</th>
      <th>防御</th>
      <th>机动</th>
      <th>后勤</th>
      <th>特性</th>
      <th>日薪</th>
      <th />
    </tr>
  );
  return (
    <div className="mil-pad">
      <h4>我的指挥官</h4>
      {data.commanders.length === 0 ? (
        <div className="dim">还没有指挥官。</div>
      ) : (
        <table className="grid">
          <thead>{head}</thead>
          <tbody>
            {data.commanders.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td className="mono">
                  {c.level}（{c.xp} 经验）
                </td>
                {statCells(c)}
                <td>{c.traits.map(traitName).join('、')}</td>
                <td className="mono">{fmtCoins(c.dailyWage)}</td>
                <td>
                  {c.fleetId != null ? <span className="dim">在 {data.fleets.find((f) => f.id === c.fleetId)?.name ?? '舰队'}</span> : <span className="dim">休整</span>}
                  <button onClick={() => confirm(`解雇指挥官「${c.name}」？不退当日日薪。`) && run(ctx, MsgType.CommanderAssign, { commanderId: c.id, dismiss: true }, '指挥官已解雇')}>解雇</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h4>本站招募（每天刷新）</h4>
      {!hasShipyard(ctx.stationId) ? (
        <div className="dim">停靠在有船坞的 NPC 空间站才能招募指挥官。</div>
      ) : data.pool.length === 0 ? (
        <div className="dim">今天的指挥官已经招完了。</div>
      ) : (
        <table className="grid">
          <thead>{head}</thead>
          <tbody>
            {data.pool.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td className="mono">{c.level}</td>
                {statCells(c)}
                <td>{c.traits.map(traitName).join('、')}</td>
                <td className="mono">{fmtCoins(c.dailyWage)}</td>
                <td>
                  <button className="primary" onClick={() => run(ctx, MsgType.CommanderHire, { commanderId: c.id }, `已招募 ${c.name}`)}>
                    招募（付首日 {fmtCoins(c.dailyWage)} 币）
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="dim" style={{ marginTop: 8 }}>
        每级 3 点属性，按特性倾向自动分配，每项最多 10 点。等级决定舰队战术技能数：1～3 级 1 个，4～6 级 2 个，7～9 级 3 个，10 级 4 个。
      </div>
    </div>
  );
}

// —— 编制模板 ——

export function TemplatesTab({ ctx }: { ctx: MilitaryCtx }) {
  const [editing, setEditing] = useState<{ id?: number; name: string; rows: { typeKey: string; count: number }[] } | null>(null);
  const start = (t?: { id: number; name: string; squadrons: { typeKey: string; count: number }[] }) =>
    setEditing(t ? { id: t.id, name: t.name, rows: t.squadrons.map((s) => ({ ...s })) } : { name: '新模板', rows: [{ typeKey: ctx.offers[0]?.typeKey ?? '', count: 5 }] });
  return (
    <div className="mil-pad">
      <div className="row">
        <button onClick={() => start()}>新建模板</button>
        <span className="dim">模板用于一键补齐舰队；舰队开着“自动补员”时，停在船坞会按模板自动补。</span>
      </div>
      <table className="grid">
        <thead>
          <tr>
            <th>名称</th>
            <th>编成</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {ctx.data.templates.map((t) => (
            <tr key={t.id}>
              <td>{t.name}</td>
              <td>{t.squadrons.map((s) => `${shipName(s.typeKey)} × ${s.count}`).join('、')}</td>
              <td>
                <button onClick={() => start(t)}>编辑</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing && (
        <div className="mil-form">
          <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} maxLength={24} />
          {editing.rows.map((r, i) => (
            <div className="row" key={i}>
              <select value={r.typeKey} onChange={(e) => setEditing({ ...editing, rows: editing.rows.map((x, k) => (k === i ? { ...x, typeKey: e.target.value } : x)) })}>
                {ctx.offers.map((o) => (
                  <option key={o.typeKey} value={o.typeKey}>
                    {shipName(o.typeKey)}
                  </option>
                ))}
              </select>
              <input type="number" min={1} max={60} value={r.count} onChange={(e) => setEditing({ ...editing, rows: editing.rows.map((x, k) => (k === i ? { ...x, count: Math.max(1, Math.floor(Number(e.target.value) || 1)) } : x)) })} style={{ width: 60 }} />
              <button onClick={() => setEditing({ ...editing, rows: editing.rows.filter((_, k) => k !== i) })}>删除</button>
            </div>
          ))}
          <div className="row">
            <button onClick={() => setEditing({ ...editing, rows: [...editing.rows, { typeKey: ctx.offers[0]?.typeKey ?? '', count: 1 }] })}>加一行</button>
            <button
              className="primary"
              disabled={!editing.rows.length || !editing.name.trim()}
              onClick={async () => {
                if (await run(ctx, MsgType.FleetTemplateSave, { templateId: editing.id, name: editing.name, squadrons: editing.rows }, '模板已保存')) setEditing(null);
              }}
            >
              保存
            </button>
            <button onClick={() => setEditing(null)}>取消</button>
          </div>
        </div>
      )}
    </div>
  );
}
