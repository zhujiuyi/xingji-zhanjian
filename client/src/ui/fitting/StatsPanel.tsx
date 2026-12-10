import type { ReactNode } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { ShipType } from '@xj/shared/config/types';
import type { Layer } from '@xj/shared/formulas/combat';
import { validateFitting, weaponHardpoint, type FittedSlots } from '@xj/shared/formulas/fitting';
import type { ShipSkillContext } from '@xj/shared/formulas/skills';
import { statsOf } from './fittingLogic';

const pack = loadConfigPack();
const LAYERS: { key: Layer; name: string; color: string; hp: 'shieldHp' | 'armorHp' | 'structureHp' }[] = [
  { key: 'shield', name: '护盾', color: 'var(--shield)', hp: 'shieldHp' },
  { key: 'armor', name: '装甲', color: 'var(--armor)', hp: 'armorHp' },
  { key: 'structure', name: '结构', color: 'var(--structure)', hp: 'structureHp' },
];
const DMG = [
  ['kin', '动能'],
  ['therm', '热能'],
  ['exp', '爆炸'],
  ['cor', '腐蚀'],
] as const;

const n0 = (n: number) => Math.round(n).toLocaleString();
const n1 = (n: number) => (Math.round(n * 10) / 10).toLocaleString();

function Bar(p: { label: string; used: number; max: number }) {
  const over = p.used > p.max + 1e-9;
  return (
    <div className="fit-res">
      <div className="lbl">
        <span>{p.label}</span>
        <span className={`mono${over ? ' over' : ''}`}>
          {n1(p.used)} / {n1(p.max)}
        </span>
      </div>
      <div className="bar">
        <div className={over ? 'over' : ''} style={{ width: `${Math.min(100, (p.used / Math.max(1e-9, p.max)) * 100)}%` }} />
      </div>
    </div>
  );
}

const Row = (p: { k: string; v: ReactNode; hint?: string }) => (
  <div className="fit-kv" title={p.hint}>
    <span>{p.k}</span>
    <span className="mono">{p.v}</span>
  </div>
);

/**
 * 属性面板（中栏）：CPU、能源占用条（超出变红）；三层血量与抗性；速度、对准时间、锁定距离和时间；DPS、EHP；能量是否可持续及能撑多久。
 * 数值全部来自 shared 的 validateFitting / fittingStats（与服务端同一份代码）。
 */
export function StatsPanel(p: { ship: ShipType; slots: FittedSlots; skills?: ShipSkillContext }) {
  const check = validateFitting(p.ship, p.slots, pack, p.skills);
  const st = statsOf(p.ship, p.slots, pack, p.skills);
  const a = st.attrs;
  return (
    <div className="fit-stats">
      <Bar label="CPU" used={check.cpuUsed} max={check.cpuMax} />
      <Bar label="能源" used={check.powerUsed} max={check.powerMax} />
      {p.ship.hardpoints && <div className="row" title="炮塔、导弹发射器分别计数，离线装备依然占用安装位">
        {(['turret','missile'] as const).map((family,index) => <span key={family}>
          {index === 0 ? '炮塔' : '发射器'} {p.slots.weapon.filter(key=>key && pack.modules[key] && weaponHardpoint(pack.modules[key])===family).length}/{p.ship.hardpoints![family]}
        </span>)}
      </div>}

      <div className="fit-sec">防御</div>
      <table className="fit-hp">
        <thead>
          <tr>
            <th />
            <th style={{ textAlign: 'right' }}>血量</th>
            {DMG.map(([k, n]) => (
              <th key={k} style={{ textAlign: 'right' }}>
                {n}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {LAYERS.map((l) => (
            <tr key={l.key}>
              <td style={{ color: l.color }}>{l.name}</td>
              <td className="mono" style={{ textAlign: 'right' }}>
                {n0(a[l.hp])}
              </td>
              {DMG.map(([k]) => (
                <td key={k} className="mono" style={{ textAlign: 'right', color: 'var(--text2)' }}>
                  {Math.round(st.resists[l.key][k] * 100)}%
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <Row k="有效血量 EHP" v={n0(st.ehp)} hint="三层血量按平均抗性折算（《舰船装配与战斗设计》2.6）" />
      <Row k="护盾回充时间" v={`${n0(a.shieldRechargeTime)} s`} />

      <div className="fit-sec">输出</div>
      <Row k="面板 DPS" v={n1(st.dps)} hint="全部武器的伤害 ÷ 周期（不含命中率）" />

      <div className="fit-sec">能量</div>
      <Row k="容量 / 回充" v={`${n0(a.energyMax)} / ${n1(a.energyRegen)}/s`} />
      <Row
        k="武器和主动模块全开"
        v={st.capStable ? <span style={{ color: 'var(--ok)' }}>可持续</span> : <span style={{ color: 'var(--warn)' }}>{n0(st.capDurationS ?? 0)} s 后耗尽</span>}
      />

      <div className="fit-sec">机动与锁定</div>
      <Row k="最大速度" v={`${n1(a.maxSpeed)} m/s`} hint="推进器只在激活时提速，这里是未激活的值" />
      <Row k="对准时间" v={`${n1(st.alignTime)} s`} />
      <Row k="跃迁速度" v={`${n1(a.warpSpeed)} AU/s`} />
      <Row k="锁定距离" v={`${n1(a.lockRange / 1000)} km`} />
      <Row k="锁定时间（基准）" v={`${n1(a.lockTimeBase)} s`} hint="对信号半径 100 m 的目标；目标越小越慢" />
      <Row k="最多锁定" v={a.maxLocks} />
      <Row k="信号半径" v={`${n0(a.signature)} m`} />
      <Row k="货舱" v={`${n0(a.cargo)} m³`} />
    </div>
  );
}
