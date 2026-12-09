import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { SignalView } from '@xj/shared/exploration/types';
import { WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import { RIFT_DEPTH_LABEL, RIFT_ENVIRONMENT_LABEL, riftModifiers, riftShipCost } from '@xj/shared/formulas/worldEvent';
import { dist } from '@xj/shared/math/vec3';
import type { RiftEnvironment } from '@xj/shared/pve/worldEventConfig';
import type { RiftPortalView, RiftQueryResult, RiftTraverseRequest } from '@xj/shared/pve/worldEventView';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { formatDistance } from '../overviewRows';

const pack = loadConfigPack();
const config = pack.worldEvent.rift;
const PORTAL = {
  entrance: { name: '裂隙入口', action: '进入裂隙' },
  deeper: { name: '深入通道', action: '进入更深层' },
  drift: { name: '漂移出口', action: '离开裂隙' },
  return: { name: '原路出口', action: '原路返回' },
} satisfies Record<RiftPortalView['form'], { name: string; action: string }>;
const EFFECT_LABEL: Record<RiftEnvironment, readonly [string, string]> = {
  magnetic: ['护盾容量', '探测强度'],
  gravity: ['速度', '装甲容量'],
  entropy: ['能量回复', '武器伤害'],
  silence: ['锁定距离', '隐身装置效果'],
};

function effectText(environment: RiftEnvironment, skill: number): string {
  return riftModifiers(config, environment, skill)
    .map(({ value }, index) => `${EFFECT_LABEL[environment][index]} ${value < 0 ? '−' : '+'}${Math.abs(value).toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%`)
    .join(' · ');
}

function remainingText(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

/** 已定位的通道与当前裂隙。距离随飞行更新，稳定度由服务器刷新。 */
export function RiftPane({ signals }: { signals: readonly SignalView[] }) {
  const changed = useUi((s) => s.dataVersion.pve);
  const skill = useUi((s) => s.skillLevels.rift_navigation ?? 0);
  const combatUntil = useUi((s) => s.shipState?.combatTimerUntil ?? 0);
  const [view, setView] = useState<RiftQueryResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [traversing, setTraversing] = useState(false);
  const identified = signals.map((signal) => signal.id).join(',');

  useEffect(() => {
    let active = true;
    let pending = false;
    const query = async () => {
      if (pending) return;
      pending = true;
      const reply = await act.conn.request(MsgType.RiftQuery);
      pending = false;
      if (!active) return;
      if (reply.ok) setView(reply.payload as RiftQueryResult);
      setFailed(!reply.ok);
    };
    void query();
    const timer = setInterval(() => void query(), 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [changed, identified, refresh]);

  const traverse = async (portalId: number) => {
    setTraversing(true);
    const response = await act.req(MsgType.RiftTraverse, { portalId } satisfies RiftTraverseRequest);
    setTraversing(false);
    if (!response.ok) setRefresh((value) => value + 1);
  };
  const me = world.me();
  const shipClass = me ? pack.ships[me.snap.typeKey]?.class : undefined;
  const flight = me?.pred.motion.state;
  const transit = flight === 'warping' || flight === 'jumping' || flight === 'docking';
  const now = Date.now();
  const space = view?.space;

  return (
    <section className="ex-rift" aria-label="深空裂隙">
      <div className="row">
        <b>深空裂隙</b>
        {space && <span>{RIFT_DEPTH_LABEL[space.depth]} · {RIFT_ENVIRONMENT_LABEL[space.environment]}</span>}
        {space && <span className={space.expiresAt - now <= config.warningS * 1000 ? 'ex-rift-warning' : 'dim'}>预计 {remainingText(space.expiresAt, now)}后闭合</span>}
      </div>
      {space && <div>{effectText(space.environment, skill)}</div>}
      {failed && <div className="row" role="status">
        <span>裂隙信息刷新失败</span>
        <button onClick={() => setRefresh((value) => value + 1)}>重试</button>
      </div>}
      {!view && !failed && <div className="dim" role="status">正在查询裂隙通道…</div>}
      {view && view.portals.length === 0 && <div className="dim">暂无可穿越的裂隙通道</div>}
      {view?.portals.map((portal) => {
        const label = PORTAL[portal.form];
        const signal = signals.find((entry) => entry.id === portal.signalId);
        const entity = portal.entityId == null ? undefined : world.entities.get(portal.entityId);
        const pos = entity?.snap.motion.pos ?? signal?.pos;
        const distance = me && pos ? dist(me.pred.pos, pos) : portal.distanceM;
        const needsApproach = distance != null && distance > config.accessRangeM;
        const canWarp = distance != null && (entity ? distance - entity.snap.radius : distance) >= WARP_MIN_DISTANCE;
        const entering = portal.form === 'entrance' || portal.form === 'deeper';
        const skillRequired = entering ? config.skills[portal.depth - 1] : 0;
        const cost = shipClass == null ? undefined : riftShipCost(config, portal.depth, shipClass);
        let unavailable = '';
        if (distance == null) unavailable = '等待通道坐标';
        else if (needsApproach) unavailable = `需接近至 ${formatDistance(config.accessRangeM)} 内`;
        else if (transit || combatUntil > world.serverNow()) unavailable = '当前航行状态或交战计时限制穿越';
        else if (skill < skillRequired) unavailable = `需要裂隙航行 ${skillRequired} 级`;
        else if (cost === null) unavailable = '当前舰级无法穿越';
        else if (cost != null && cost > portal.stability) unavailable = '裂隙稳定度不足';
        return (
          <div className="ex-site" key={portal.id}>
            <div className="row">
              <b>{label.name}</b>
              {signal && <span className="mono">{signal.code}</span>}
              {entering && <span>{RIFT_DEPTH_LABEL[portal.depth]} · {RIFT_ENVIRONMENT_LABEL[portal.environment]}</span>}
            </div>
            {entering && <div>{effectText(portal.environment, skill)}</div>}
            <div className="row dim">
              <span>稳定度 {portal.stability}</span>
              <span>预计 {remainingText(portal.expiresAt, now)}后闭合</span>
              {entering && <span>所需裂隙航行 {skillRequired} 级</span>}
              {cost != null && <span>本舰消耗 {cost} 点</span>}
              {distance != null && <span className="mono">{formatDistance(distance)}</span>}
            </div>
            <div className="row">
              {needsApproach && portal.entityId != null && (
                <button disabled={transit || traversing} onClick={() => void (canWarp ? act.warpTo(portal.entityId!, 0) : act.approach(portal.entityId!))}>
                  {canWarp ? '跃迁至通道' : '接近通道'}
                </button>
              )}
              <button disabled={!!unavailable || traversing} onClick={() => void traverse(portal.id)}>{label.action}</button>
              {unavailable && <span className="dim">{unavailable}</span>}
            </div>
          </div>
        );
      })}
    </section>
  );
}
