import { useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { contributionHirePerDay } from '@xj/shared/formulas/nation';
import type { FleetInfo, FleetTactics } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { useContainer } from '../inventory/ItemActions';
import type { MilitaryCtx } from './MilitaryWindow';
import {
  CREW_NAME,
  fleetsHere,
  fmtCoins,
  FORMATION_NAME,
  hasShipyard,
  hirePreview,
  ordersText,
  PRIORITY_NAME,
  shipName,
  shipsOf,
  STANCE_NAME,
  STAT_NAME,
  STATUS_NAME,
  stationName,
  tacticSlots,
  traitName,
  whereText,
} from './militaryLogic';

/** 发请求，成功后刷新并（可选）提示。 */
async function run(ctx: MilitaryCtx, type: MsgType, payload: unknown, okText?: string): Promise<boolean> {
  const r = await act.req(type, payload);
  if (r.ok) {
    if (okText) useUi.getState().toast(okText, 'info');
    ctx.reload();
  }
  return r.ok;
}

// —— 舰队 ——

export function FleetsTab({ ctx }: { ctx: MilitaryCtx }) {
  const { data } = ctx;
  const sel = data.fleets.find((f) => f.id === ctx.selectedFleet) ?? data.fleets[0] ?? null;
  if (!data.fleets.length) {
    return (
      <div className="mil-msg">
        还没有舰队。停靠在有船坞的 NPC 空间站，在“船坞雇佣”页签雇佣舰船。
        <div>
          <button onClick={() => ctx.goTab('hire')}>去雇佣</button>
        </div>
      </div>
    );
  }
  return (
    <div className="mil-split">
      <div className="mil-list">
        <table className="grid">
          <thead>
            <tr>
              <th>舰队</th>
              <th>舰数</th>
              <th>状态</th>
              <th>位置</th>
            </tr>
          </thead>
          <tbody>
            {data.fleets.map((f) => (
              <tr key={f.id} className={sel?.id === f.id ? 'sel' : ''} onClick={() => ctx.selectFleet(f.id)}>
                <td>{f.name}</td>
                <td className="mono">{shipsOf(f)}</td>
                <td className={`st-${f.status}`}>{STATUS_NAME[f.status]}</td>
                <td>{whereText(f)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sel && <FleetDetail ctx={ctx} f={sel} />}
    </div>
  );
}

function FleetDetail({ ctx, f }: { ctx: MilitaryCtx; f: FleetInfo }) {
  const [name, setName] = useState(f.name);
  const [moveTo, setMoveTo] = useState<number | ''>('');
  const [moveN, setMoveN] = useState(1);
  const others = ctx.data.fleets.filter((x) => x.id !== f.id && x.systemId === f.systemId && x.stationId === f.stationId);
  const cmd = ctx.data.commanders.find((c) => c.id === f.commanderId);
  const busy = f.status === 'combat' || f.status === 'marching';
  const tactics = (t: Partial<FleetTactics>) => run(ctx, MsgType.FleetTactics, { fleetId: f.id, tactics: t });
  return (
    <div className="mil-detail">
      <div className="row">
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={24} style={{ width: 160 }} />
        <button disabled={name.trim() === f.name || !name.trim()} onClick={() => run(ctx, MsgType.FleetOrganize, { op: 'rename', fleetId: f.id, name })}>
          改名
        </button>
        <span className="dim">
          {STATUS_NAME[f.status]} · {whereText(f)} · 日租 {fmtCoins(f.dailyRent)} {f.rentCurrency === 'contribution' ? '点贡献' : '币'}
        </span>
      </div>
      <div className="row dim">当前指令：{ordersText(f)}（在战略地图上选中舰队右键下令）</div>
      <div className="row dim">当前指挥者 {f.currentCommander ?? cmd?.name ?? 'AI'}</div>
      <h4>中队</h4>
      <table className="grid">
        <thead>
          <tr>
            <th>型号</th>
            <th>数量</th>
            <th>船员</th>
            <th>血量</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {f.squadrons.map((s) => (
            <tr key={s.id}>
              <td data-acquire={s.typeKey}>{shipName(s.typeKey)}</td>
              <td className="mono">{s.count}</td>
              <td>{s.crewMix ? (Object.keys(CREW_NAME) as (keyof typeof CREW_NAME)[])
                .filter(grade => s.crewMix?.[grade]).map(grade => `${CREW_NAME[grade]} ×${s.crewMix?.[grade]}`).join('、') : CREW_NAME[s.crewGrade]}</td>
              <td className="mono">{Math.round(s.hp * 100)}%</td>
              <td>
                <button disabled={busy} onClick={() => confirm(`解雇 1 艘${shipName(s.typeKey)}？不退租金。`) && run(ctx, MsgType.FleetDismiss, { fleetId: f.id, squadronId: s.id, count: 1 })}>
                  解雇 1 艘
                </button>
                <select value={moveTo} onChange={(e) => setMoveTo(e.target.value === '' ? '' : Number(e.target.value))} disabled={busy}>
                  <option value="">调到…</option>
                  <option value={-1}>新舰队</option>
                  {others.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
                <input type="number" min={1} max={s.count} value={moveN} onChange={(e) => setMoveN(Math.max(1, Math.min(s.count, Math.floor(Number(e.target.value) || 1))))} style={{ width: 48 }} />
                <button
                  disabled={busy || moveTo === ''}
                  onClick={() =>
                    moveTo === -1
                      ? run(ctx, MsgType.FleetOrganize, { op: 'newFleet', fromSquadronId: s.id, count: moveN, name: `${f.name}·分队` })
                      : run(ctx, MsgType.FleetOrganize, { op: 'moveShips', fromSquadronId: s.id, toFleetId: moveTo, count: moveN })
                  }
                >
                  调动
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>指挥官</h4>
      <div className="row">
        {cmd ? (
          <span>
            {cmd.name} · {cmd.level} 级 · 进攻 {cmd.attack} 防御 {cmd.defense} 机动 {cmd.mobility} 后勤 {cmd.logistics} · {cmd.traits.map(traitName).join('、')} · 战术技能 {tacticSlots(cmd.level)} 个
          </span>
        ) : (
          <span className="dim">没有指挥官</span>
        )}
        <select
          value={cmd?.id ?? ''}
          disabled={f.status === 'combat'}
          onChange={(e) => run(ctx, MsgType.CommanderAssign, { commanderId: Number(e.target.value || cmd?.id), fleetId: e.target.value ? f.id : null })}
        >
          <option value="">{cmd ? '摘下指挥官' : '派指挥官…'}</option>
          {ctx.data.commanders.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}（{c.level} 级{c.fleetId != null && c.fleetId !== f.id ? '，在其他舰队' : ''}）
            </option>
          ))}
        </select>
      </div>
      <h4>战术风格</h4>
      <div className="row">
        <label>
          交战态度
          <select value={f.tactics.stance} onChange={(e) => tactics({ stance: e.target.value as FleetTactics['stance'] })}>
            {Object.entries(STANCE_NAME).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          优先目标
          <select value={f.tactics.priority} onChange={(e) => tactics({ priority: e.target.value as FleetTactics['priority'] })}>
            {Object.entries(PRIORITY_NAME).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          阵型
          <select value={f.tactics.formation} onChange={(e) => tactics({ formation: e.target.value as FleetTactics['formation'] })}>
            {Object.entries(FORMATION_NAME).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          撤退条件
          <select value={f.tactics.retreatAt} onChange={(e) => tactics({ retreatAt: Number(e.target.value) })}>
            {[0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1].map((v) => (
              <option key={v} value={v}>
                {v >= 1 ? '死守' : `损失 ${v * 100}%`}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="row">
        <label>
          <input type="checkbox" checked={f.autoReplenish} onChange={(e) => run(ctx, MsgType.FleetTactics, { fleetId: f.id, autoReplenish: e.target.checked })} />
          自动补员（停在船坞时按模板补齐）
        </label>
        <label>
          <input type="checkbox" checked={f.ownerOnly} onChange={(e) => run(ctx, MsgType.FleetTactics, { fleetId: f.id, ownerOnly: e.target.checked })} />
          仅本人指挥（屏蔽托管授权）
        </label>
      </div>
      <div className="row">
        {ctx.data.templates.length > 0 && (
          <select
            value=""
            disabled={f.status !== 'docked'}
            onChange={(e) => e.target.value && run(ctx, MsgType.FleetTemplateApply, { fleetId: f.id, templateId: Number(e.target.value) }, '已按模板补齐')}
          >
            <option value="">按模板补齐…</option>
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

// —— 船坞雇佣 ——

export function HireTab({ ctx }: { ctx: MilitaryCtx }) {
  const [typeKey, setTypeKey] = useState(ctx.offers[0]?.typeKey ?? '');
  const [count, setCount] = useState(1);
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
    return <div className="mil-msg">雇佣要停靠在有船坞的 NPC 空间站（有“工业”服务的空间站；万象星域禁止军队，不能雇佣）。</div>;
  }
  return (
    <div className="mil-pad">
      <div className="dim">在 {stationName(ctx.stationId)} 雇佣：雇佣时付首日租金，之后每天自动扣；余额不够付日租时整支舰队解雇。舰船被毁不用赔偿。</div>
      <table className="grid" style={{ marginTop: 8 }}>
        <thead>
          <tr>
            <th />
            <th>型号</th>
            <th>兵力点</th>
            <th>游戏币日租</th>
          </tr>
        </thead>
        <tbody>
          {ctx.offers.map((o) => (
            <tr key={o.typeKey} data-acquire={o.typeKey} className={o.typeKey === typeKey ? 'sel' : ''} onClick={() => setTypeKey(o.typeKey)}>
              <td>
                <input type="radio" checked={o.typeKey === typeKey} readOnly />
              </td>
              <td>{shipName(o.typeKey)}</td>
              <td className="mono">{o.strength}</td>
              <td className="mono">{fmtCoins(o.dailyRent)} 币</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row" style={{ marginTop: 8 }}>
        <label>
          数量
          <input type="number" min={1} max={60} value={count} onChange={(e) => setCount(Math.max(1, Math.min(60, Math.floor(Number(e.target.value) || 1))))} style={{ width: 60 }} />
        </label>
        <label>
          编入
          <select value={target} onChange={(e) => setTarget(e.target.value === '' ? '' : Number(e.target.value))}>
            <option value="">新舰队</option>
            {here.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        {target === '' && ctx.data.canHireWithContribution && <label>
          支付方式
          <select value={payWith} onChange={(event) => setPayWith(event.target.value === 'contribution' ? 'contribution' : 'coins')}>
            <option value="coins">游戏币</option>
            <option value="contribution">可用贡献</option>
          </select>
        </label>}
        <span>
          首日租金 <b className="mono">{fmtCoins(firstDayCost)}</b> {currency === 'contribution' ? '点贡献' : '币'} · 雇佣后 舰船 {pv.ships} / {ctx.data.limits.ships}、兵力点 {pv.strength} / {ctx.data.limits.strength}
        </span>
        {hasVoucher && <label><input type="checkbox" checked={voucher} onChange={(event) => setVoucher(event.target.checked)} /> 使用一周免费雇佣券</label>}
      </div>
      {pv.blocked && <div className="warn">{pv.blocked}</div>}
      <div className="row">
        <button
          className="primary"
          disabled={!!pv.blocked || !offer}
          onClick={async () => {
            const r = await act.req(MsgType.FleetRecruit, { typeKey, count, fleetId: target === '' ? null : target, payWith: currency, useRookieVoucher: useVoucher });
            if (r.ok) {
              useUi.getState().toast(`已雇佣 ${shipName(typeKey)} × ${count}`, 'info');
              ctx.selectFleet((r.payload as FleetInfo).id);
              ctx.reload();
            }
          }}
        >
          雇佣
        </button>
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
