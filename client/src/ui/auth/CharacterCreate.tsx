import { useEffect, useState } from 'react';
import type { FactionKey } from '@xj/shared/config/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { DEFAULT_PORTRAIT, type PortraitKey } from '@xj/shared/appearance/types';
import * as api from '../../net/api';
import { PortraitPicker } from '../appearance/PortraitPicker';
import { iconUrl } from '../../scene/assets';
import { OrbitalBackdrop } from './OrbitalBackdrop';

const ships = {xuanqiong:'玄甲', yaoguang:'照壁', nomos:'NS-10', oseria:'芙蕾'};

/** 势力简介（《世界观设定》；建角色第 1 步）。 */
const FACTIONS: { key: FactionKey; name: string; color: string; intro: string; newbie: string }[] = [
  { key: 'xuanqiong', name: '玄穹帝国', color: '#B23A3A', intro: '西北的星际帝国，重装甲与动能巨炮、工程要塞。', newbie: '砺锋' },
  { key: 'yaoguang', name: '曜光联邦', color: '#6FB7FF', intro: '东北的共和联邦，能量武器、强护盾与相位科技。', newbie: '初光' },
  { key: 'nomos', name: '诺摩斯共识体', color: '#DDE3EA', intro: '东南的智械共识，隐身电子战与无人智械舰队。', newbie: 'Δ-7 接入站' },
  { key: 'oseria', name: '奥瑟里亚群落', color: '#8E6CFF', intro: '西南的生物群落，自我再生、腐蚀伤害与虫群母舰。', newbie: '苗圃' },
];

/** 背景（《成长、探索与 PvE 设计》6.1 表；起始技能在 M4 技能体系接入后生效）。 */
const BACKGROUNDS: { key: string; type: string; names: Record<FactionKey, string>; skills: string }[] = [
  { key: 'military', type: '军旅', names: { xuanqiong: '军校候补生', yaoguang: '学院卫队', oseria: '护巢者', nomos: '防卫执行体' }, skills: '小型武器操作、射击学' },
  { key: 'artisan', type: '工匠', names: { xuanqiong: '工坊学徒', yaoguang: '工程学徒', oseria: '培育者', nomos: '维护单元' }, skills: '采矿学、制造学' },
  { key: 'wanderer', type: '行者', names: { xuanqiong: '边民', yaoguang: '游学者', oseria: '漂泊孢', nomos: '巡检单元' }, skills: '天体扫描、交易学' },
];
const restorationBonus = loadConfigPack().faction.restorationBonus;

/** 创建角色时选出身、背景和头像。 */
export function CharacterCreate({ onCreated }: { onCreated: () => void }) {
  const [fallenFactions, setFallenFactions] = useState<FactionKey[]>([]);
  const [faction, setFaction] = useState<FactionKey>('xuanqiong');
  const [bg, setBg] = useState('military');
  const [portrait, setPortrait] = useState<PortraitKey>(DEFAULT_PORTRAIT);
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void api.me().then((me) => { if (active) setFallenFactions(me?.fallenFactions ?? []); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const submit = async () => {
    if (busy || name.trim().length < 2) return;
    setBusy(true);
    setErr('');
    const e = await api.createCharacter(name.trim(), faction, bg, portrait);
    setBusy(false);
    if (e) setErr(api.apiErrorText(e));
    else onCreated();
  };
  const f = FACTIONS.find((x) => x.key === faction)!;
  return (
    <div className="login pilot-create">
      <OrbitalBackdrop/>
      <div className="login-box" style={{ width: 'min(874px, calc(100vw - 24px))', maxHeight: 'calc(100vh - 24px)', overflow: 'auto' }}>
        <div className="auth-kicker">PILOT REGISTRATION // CLONE INITIALIZATION</div>
        <h1>创建舰长档案</h1>
        <div style={{ color: 'var(--text2)', fontSize: 12 }}>1 · 选择出身势力（想和朋友加入同一军团，请选择同一势力）</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          {FACTIONS.map((x) => (
            <button
              key={x.key}
              className={`faction-card${faction === x.key ? ' selected active' : ''}`}
              style={{ borderColor: faction === x.key ? x.color : undefined, ['--card-color' as string]: x.color }}
              onClick={() => setFaction(x.key)}
              aria-pressed={faction===x.key}
            >
              <img src={iconUrl(ships[x.key])??undefined} alt="" draggable={false}/>
              <div style={{ color: x.color, fontSize: 14, fontWeight: 700 }}>{x.name}</div>
              <div style={{ color: 'var(--text2)', fontSize: 12, lineHeight: 1.45 }}>{x.intro}</div>
              <div style={{ color: 'var(--text3)', fontSize: 11 }}>出生星系：{x.newbie}</div>
              {fallenFactions.includes(x.key) && <div style={{ color: 'var(--warn)', fontSize: 11 }}>
                亡国援助 · 贡献 +{Math.round(restorationBonus.rate * 100)}%，持续至复国或角色满 {restorationBonus.ageDays} 天
              </div>}
            </button>
          ))}
        </div>
        <div style={{ color: 'var(--text2)', fontSize: 12 }}>2 · 选择出身背景</div>
        <div style={{ display: 'flex', gap: 8 }}>
          {BACKGROUNDS.map((b) => (
            <button key={b.key} className={bg === b.key ? 'active' : ''} style={{ flex: 1, height: 'auto', padding: '8px 10px', flexDirection: 'column', gap: 2 }} onClick={() => setBg(b.key)}>
              <div style={{ fontWeight: 600 }}>{b.names[faction]}</div>
              <div style={{ color: 'var(--text3)', fontSize: 11 }}>
                {b.type} · {b.skills}
              </div>
            </button>
          ))}
        </div>
        <div style={{ color: 'var(--text2)', fontSize: 12 }}>3 · 选择飞行员肖像</div>
        <PortraitPicker faction={faction} value={portrait} onChange={setPortrait} disabled={busy} />
        <div className="auth-field">
          <label>4 · 舰长代号（2～12 个字，中文、字母、数字，全服唯一）</label>
          <input value={name} maxLength={12} placeholder="输入你的舰长名字" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void submit()} />
        </div>
        <button className="btn-gold auth-submit" disabled={busy || name.trim().length < 2} onClick={() => void submit()}>
          {busy ? '正在生成克隆体…' : `以 ${f.name} · ${BACKGROUNDS.find((b) => b.key === bg)!.names[faction]} 的身份启航`}
        </button>
        {err && <div style={{ color: 'var(--danger)', fontSize: 12 }}>{err}</div>}
      </div>
    </div>
  );
}
