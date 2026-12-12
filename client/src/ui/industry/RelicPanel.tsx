import { useState } from 'react';
import type { ConfigPack } from '@xj/shared/config/types';
import type { IndustryListView, JobView, RelicJobStartPayload } from '@xj/shared/econ/types';
import { canStartRemotely, engineeredTimeS } from '@xj/shared/formulas/industry';
import { identifiedRelic, identifyTimeS, relicChance } from '@xj/shared/formulas/relic';
import { DECRYPTORS } from '@xj/shared/formulas/science';
import { MsgType } from '@xj/shared/protocol/messages';
import { jumps } from '@xj/shared/world/route';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { fmtDuration, industryErrorText, isScienceJob, linesUsed, observeServerTime } from './industryState';

const map = loadStarMap();

export function RelicPanel({ pack, data, onStarted }: { pack: ConfigPack; data: IndustryListView | null; onStarted: () => void }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [chip, setChip] = useState('');
  const [working, setWorking] = useState(false);
  const levels = useUi((s) => s.skillLevels);
  const location = useUi((s) => s.location);
  const balance = useUi((s) => s.wallet);
  const config = pack.relic;
  const items = data?.relics ?? [];
  const item = items.find((r) => r.itemId === selected) ?? items[0];
  if (!data) return <div className="ind-msg">读取中…</div>;
  if (!config || !item) return <div className="ind-msg">机库里没有可鉴定或逆向的遗物。</div>;

  const raw = config.grades[item.typeKey];
  const identified = identifiedRelic(config, item.typeKey);
  if (!raw && !identified) return null;
  const station = data.scienceStations?.find((s) => s.stationId === item.stationId);
  const systemId = station?.systemId ?? map.stations[item.stationId]?.systemId;
  const from = location?.systemId;
  const reachable = canStartRemotely(pack.economy, levels.remote_management ?? 0, {
    dockedAtStation: location?.stationId === item.stationId,
    jumps: systemId == null || from == null ? Infinity : jumps(map, from, systemId),
    sameRegion: systemId != null && from != null && map.systems[systemId]?.regionId === map.systems[from]?.regionId,
  });
  const stationAllows = station?.engineering ?? pack.stations[map.stations[item.stationId]?.stationType]?.services.includes('industry');
  const time = raw ? identifyTimeS(pack, config, levels) : identified!.grade.timeS;
  const timeS = station ? engineeredTimeS(time, station.timeReduction, station.researchTime) : time;
  const fee = raw?.identifyFee ?? 0;
  const skills = raw ? ['archaeology'] : ['reverse_engineering', identified!.category.skill];
  const missingSkill = skills.find((skill) => !(levels[skill] >= 1));
  const full = linesUsed(data.jobs.filter(isScienceJob)) >= (data.researchLines ?? 1);
  const unavailable = !stationAllows ? '这个空间站没有可用的科研设施' : !reachable ? '超出远程开工范围'
    : missingSkill ? `需要${pack.skills[missingSkill]?.name ?? missingSkill} 1 级` : balance < fee ? '余额不足' : full ? '科研线已满' : null;

  const start = async () => {
    const request: RelicJobStartPayload = raw ? { activity: 'relicIdentify', itemId: item.itemId }
      : { activity: 'relicReverse', itemId: item.itemId, ...(chip ? { decryptor: chip } : {}) };
    setWorking(true);
    try {
      const result = await conn.request(MsgType.IndustryStart, request);
      if (!result.ok) {
        useUi.getState().toast(industryErrorText(pack, result.code, result.params));
        return;
      }
      const job = result.payload as JobView;
      observeServerTime(job.startedAt);
      useUi.getState().toast(`已开工，预计耗时 ${fmtDuration((job.endsAt - job.startedAt) / 1000)}`, 'info');
      onStarted();
    } finally {
      setWorking(false);
    }
  };

  return <div className="ind-col">
    <div className="ind-form">
      <label className="ind-row" data-acquire={item.typeKey}>
        遗物
        <select value={item.itemId} onChange={(event) => { setSelected(Number(event.target.value)); setChip(''); }}>
          {items.map((relic) => <option key={relic.itemId} value={relic.itemId}>
            {pack.names[relic.typeKey] ?? relic.typeKey} ×{relic.quantity} · {data.scienceStations?.find((s) => s.stationId === relic.stationId)?.name ?? map.stations[relic.stationId]?.name ?? relic.stationId}
          </option>)}
        </select>
      </label>
      {raw ? <div className="ind-row">鉴定费 {fee.toLocaleString('zh-CN')} 币</div> : identified && <>
        <div className="ind-row">通用研究数据 {identified.grade.data} 点</div>
        <label className="ind-row">
          推演芯片
          <select value={chip} onChange={(event) => setChip(event.target.value)}>
            <option value="">不使用</option>
            {Object.keys(DECRYPTORS).map((key) => <option key={key} value={key}>{pack.names[key] ?? key}</option>)}
          </select>
        </label>
        <div className="ind-row">成功率 {Math.round(relicChance(pack, config, identified.grade, identified.category, levels, chip) * 1_000) / 10}%</div>
        <div className="ind-row">可能获得的蓝图 {identified.category.products.map((key) => pack.names[key] ?? key).join('、')}</div>
        <div className="ind-row">成功获得同类别的 T5 研发逆向档案，并产出 {identified.grade.runs.min}～{identified.grade.runs.max} 次蓝图拷贝；失败返还 {Math.floor(identified.grade.data / 2)} 点研究数据。</div>
      </>}
      <div className="ind-row">预计耗时 {fmtDuration(timeS)}</div>
      {unavailable && <div className="ind-msg">{unavailable}</div>}
      <button disabled={working || !!unavailable} onClick={() => void start()}>{raw ? '开始鉴定' : '开始逆向'}</button>
    </div>
  </div>;
}
