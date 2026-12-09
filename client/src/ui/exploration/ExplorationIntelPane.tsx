import { useEffect, useState } from 'react';
import { WEAVER_RECORD } from '@xj/shared/exploration/archive';
import type { ExplorationIntel } from '@xj/shared/exploration/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';

const map = loadStarMap();

export function ExplorationIntelPane() {
  const systemId = useUi((s) => s.location?.systemId);
  const stationId = useUi((s) => s.location?.stationId);
  const changed = useUi((s) => s.dataVersion.pve + s.dataVersion.exploration);
  const [intel, setIntel] = useState<ExplorationIntel | null>(null);
  useEffect(() => {
    let active = true;
    void act.conn.request(MsgType.ExplorationIntelQuery).then((r) => {
      if (active && r.ok) setIntel(r.payload as ExplorationIntel);
    });
    return () => { active = false; };
  }, [systemId, stationId, changed]);
  if (!intel) return null;
  const { clues, archive } = intel;
  return <>
    <details open={clues.length > 0}>
      <summary>追踪线索（{clues.length}）</summary>
      {!clues.length && <p className="dim">暂无追踪坐标。</p>}
      {clues.map((c) => <div key={c.signalId} className="ex-site">
        <b>{c.name}</b> · {map.systems[c.systemId]?.name ?? c.systemId} · {c.tier} 级 · 第 {c.depth} 环
        <div className="row">
          {c.systemId !== systemId ? <button onClick={() => void act.setDestination(c.systemId)}>设为目的地</button>
            : c.beaconId != null ? <button onClick={() => void act.warpTo(c.beaconId!, 0)}>跃迁至坐标</button> : <span className="dim">离站后可跃迁</span>}
          <span className="dim">有效至 {new Date(c.expiresAt).toLocaleString()}</span>
        </div>
      </div>)}
    </details>
    <details>
      <summary>织网档案 · {WEAVER_RECORD.name}（{archive.pages.length}/{WEAVER_RECORD.pages.length}）</summary>
      {archive.pages.map((index) => <p key={index}>{index + 1}. {WEAVER_RECORD.pages[index]}</p>)}
      <div>星图情报 {archive.chartIntel} 份 · 外观收藏 {archive.appearances} 份</div>
      {archive.title && <div>已解锁称号「{archive.title}」</div>}
      {archive.firstDiscoverer && <div>首位集齐者：{archive.firstDiscoverer}</div>}
    </details>
  </>;
}
