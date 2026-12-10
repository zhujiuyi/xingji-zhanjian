import { WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import { INVASION_STAGE_LABEL } from '@xj/shared/formulas/worldEvent';
import { dist } from '@xj/shared/math/vec3';
import type { WorldEventQueryResult } from '@xj/shared/pve/types';
import type { WorldEventPrizeView } from '@xj/shared/pve/worldEventView';
import { loadStarMap } from '@xj/shared/world/starMap';
import { approach, warpTo } from '../../game/actions';
import { setDestination } from '../../map/routeActions';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { formatPveTime, systemName, worldEventName } from './pveState';

const planets = loadStarMap().planets;
const prizeRanks = ['参与', '主力', '首功'];

function travelToTarget(id: number): void {
  const ship = world.me();
  const target = world.entities.get(id);
  if (ship && target && dist(ship.pred.pos, target.pred.pos) - target.snap.radius < WARP_MIN_DISTANCE) {
    void approach(id);
  } else {
    void warpTo(id);
  }
}

export function WorldEventDetails({ event }: { event: WorldEventQueryResult['events'][number] }) {
  const location = useUi((s) => s.location);
  const { fronts, targets, startsAt } = event;
  const omen = event.stage === 'omen';
  const objective = event.kind === 'weaverEcho' ? '扫描定位织星者巨构，前往破解遗迹容器。'
    : event.kind === 'meteorShower' ? '扫描定位富矿信号，采集临时矿带。'
    : event.kind === 'oreBoom' ? '这一星域将在活动期间出现更多富矿信号。'
    : event.kind === 'relicSurge' ? '这一星域将在活动期间出现更多遗迹信号。' : null;

  return (
    <details className="pve-event-details">
      <summary>{targets?.length ? '前线与目标' : '事件详情'}</summary>
      {objective && <div className="pve-event-note">{objective}</div>}
      {objective && event.systemIds.length === 1 && location?.systemId !== event.systemIds[0]
        && <button type="button" onClick={() => void setDestination(event.systemIds[0])}>设为目的地</button>}
      {startsAt != null && startsAt > 0 && (
        <div className="pve-event-note">{omen ? '预计爆发' : '开始时间'} {formatPveTime(startsAt)}</div>
      )}
      {!!fronts?.length && <>
        <h4>前线</h4>
        <ul className="pve-event-list">
          {fronts.map((front) => {
            const finished = front.stage === 'won' || front.stage === 'failed';
            return (
              <li key={front.systemId}>
                <span>{systemName(front.systemId)} · {omen ? '待爆发' : INVASION_STAGE_LABEL[front.stage]}</span>
                {front.planetId != null && <span>· 围困 {planets[front.planetId]?.name ?? `星球 #${front.planetId}`}</span>}
                {!omen && !finished && front.dueAt > 0 && <span>· 截止 {formatPveTime(front.dueAt)}</span>}
                {!finished && location && location.systemId !== front.systemId && (
                  <button type="button" onClick={() => void setDestination(front.systemId)}>设为目的地</button>
                )}
              </li>
            );
          })}
        </ul>
      </>}
      {!!targets?.length && <>
        <h4>目标</h4>
        <ul className="pve-event-list">
          {targets.map(({ id, name, systemId, remaining, entityId }) => (
            <li key={id}>
              <span>{name} · {systemName(systemId)} · 剩余 {remaining}</span>
              {remaining > 0 && entityId != null && location?.systemId === systemId && (
                location.stationId == null
                  ? <button type="button" onClick={() => travelToTarget(entityId)}>前往目标</button>
                  : <span className="pve-event-note">离站后可前往</span>
              )}
            </li>
          ))}
        </ul>
      </>}
    </details>
  );
}

export function WorldEventPrizes({ prizes }: { prizes: WorldEventPrizeView[] }) {
  return (
    <section className="pve-event-prizes">
      <h3>已获奖励</h3>
      {prizes.length ? (
        <ul className="pve-event-list">
          {prizes.map(({ eventId, kind, rank, title }) => (
            <li key={eventId}>
              <span>{worldEventName(kind)} #{eventId} · {prizeRanks[rank - 1] ?? `第 ${rank} 档`}</span>
              {title && <span>· 称号「{title}」</span>}
            </li>
          ))}
        </ul>
      ) : <div className="pve-event-note">暂无世界事件奖励。</div>}
    </section>
  );
}
