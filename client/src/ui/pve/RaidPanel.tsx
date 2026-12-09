import { useEffect, useRef, useState, type FormEvent } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { ShipClassKey } from '@xj/shared/config/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type {
  RaidClaimRequest, RaidInstanceView, RaidJoinRequest, RaidOpenRequest, RaidQueryResult,
  RaidStatus, RaidTemplateView, RaidTraverseRequest,
} from '@xj/shared/pve/raidTypes';
import type { ContactSearchResult } from '@xj/shared/social/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn, req, showError } from '../../game/actions';
import { setDestination } from '../../map/routeActions';
import { useUi, type LocationState } from '../../state/store';
import { world } from '../../state/world';
import { SHIP_CLASS_NAME } from '../inventory/itemInfo';
import { formatPveTime, PVE_TABS, systemName } from './pveState';
import './raid.css';

const pack = loadConfigPack();
const systems = loadStarMap().systems;
const STATUS: Record<RaidStatus, string> = {
  forming: '组队中', active: '进行中', cleared: '已通关', escaped: '首领已撤离', expired: '已到期',
};
const FAILURE_TEXT: Partial<Record<string, string>> = {
  raidAlreadyActive: '当前已有开放的团队空间',
  raidClosed: '团队空间已关闭',
  raidFleetClass: '随行舰队含有该空间限制的舰级',
  raidFleetLocked: '随行舰队须在队长首次进入时选定',
  raidFleetOwner: '没有调遣这支舰队的权限',
  raidFleetSize: '随行舰队的舰船数量超出限制',
  raidFleetUnavailable: '随行舰队须在入口星系空闲驻守',
  raidInviteUnavailable: '所选角色目前无法受邀',
  raidLobbyClosed: '组队已结束',
  raidNeedsInvite: '需要队长邀请',
  raidNeedsLeader: '等待队长进入',
  raidNoChest: '当前没有可领取的首领奖励',
  raidOrigin: '需要在入口所在的普通星系执行这项操作',
  raidPartyFull: '队伍人数已满',
  raidShipClass: '请换乘允许的舰级',
};

type RaidRequests = {
  [MsgType.RaidOpen]: RaidOpenRequest;
  [MsgType.RaidJoin]: RaidJoinRequest;
  [MsgType.RaidTraverse]: RaidTraverseRequest;
  [MsgType.RaidClaim]: RaidClaimRequest;
};
type RaidCommand = <T extends keyof RaidRequests>(type: T, payload: RaidRequests[T]) => Promise<void>;
type RaidLocation = Pick<LocationState, 'systemId' | 'stationId'>;

interface RaidContext {
  location: RaidLocation | null;
  characterId: number | null;
  shipClass?: ShipClassKey;
  busy: boolean;
  run: RaidCommand;
}

const isLive = ({ status }: RaidInstanceView): boolean => status === 'forming' || status === 'active';
const isInside = (raid: RaidInstanceView, location: RaidLocation | null): boolean =>
  raid.privateSystemId != null && raid.privateSystemId === location?.systemId;
const itemName = (key: string): string => pack.names[key] ?? key;

function ObjectiveCountdown({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span>目标倒计时 {Math.max(0, Math.ceil((until - now) / 1000))} 秒</span>;
}

interface RaidInstanceProps {
  raid: RaidInstanceView;
  template?: RaidTemplateView;
  ctx: RaidContext;
  fleets: NonNullable<RaidQueryResult['fleets']>;
  hasLiveRaid: boolean;
}

function RaidAccess({ raid, template, ctx, fleets, hasLiveRaid }: RaidInstanceProps) {
  const [fleetId, setFleetId] = useState<number>();
  const { location, characterId, shipClass, busy, run } = ctx;
  const { id, status } = raid;
  if (isInside(raid, location)) {
    return <button type="button" disabled={busy} onClick={() => void run(MsgType.RaidTraverse, { id })}>离开团队空间</button>;
  }
  if (!location || raid.leaderId == null || !isLive(raid)) return null;

  const forming = status === 'forming';
  if (forming && raid.leaderId !== characterId && !raid.invited) return <span className="raid-note">等待队长进入</span>;
  if (!forming && raid.invited) return null;
  if (location.systemId !== raid.systemId) {
    return <button type="button" onClick={() => void setDestination(raid.systemId)}>设为目的地</button>;
  }
  const action = raid.invited ? '接受邀请' : '进入';
  if (location.stationId != null) return <span className="raid-note">离站后可{action}</span>;
  if (shipClass != null && template != null && !template.classes.includes(shipClass)) {
    return <span className="raid-note">请换乘允许的舰级后再{action}</span>;
  }
  if (raid.invited) {
    if (hasLiveRaid) return <span className="raid-note">当前已有开放的团队空间</span>;
    return <button type="button" disabled={busy} onClick={() => void run(MsgType.RaidJoin, { id })}>接受邀请</button>;
  }

  const canSelectFleet = forming && fleets.length > 0;
  const selectedFleet = canSelectFleet ? fleets.find((fleet) => fleet.id === fleetId) : undefined;
  return <>
    {canSelectFleet && <label className="raid-line">
      随行 NPC 舰队
      <select value={selectedFleet?.id ?? ''} onChange={(e) => setFleetId(e.target.value === '' ? undefined : Number(e.target.value))} disabled={busy}>
        <option value="">无随行舰队</option>
        {fleets.map((fleet) => <option key={fleet.id} value={fleet.id}>{fleet.name}（{fleet.ships} 艘）</option>)}
      </select>
    </label>}
    <button type="button" disabled={busy} onClick={() => void run(MsgType.RaidTraverse, { id, ...(selectedFleet && { fleetId: selectedFleet.id }) })}>
      {forming ? '进入并开始' : '进入团队空间'}
    </button>
  </>;
}

function RaidInstance(props: RaidInstanceProps) {
  const { raid, template, ctx } = props;
  const { location, busy, run } = ctx;
  const { id, status, stage, reward } = raid;
  const docked = location?.stationId != null;
  const phase = template?.stages[stage - 1];
  const stageName = raid.stageName ?? phase?.name;
  const guidance = raid.guidance ?? phase?.guidance;
  const name = raid.name ?? template?.name ?? itemName(raid.templateKey);
  const statusName = STATUS[status as RaidStatus] ?? status;
  const drops = reward?.drops.map((drop) => `${itemName(drop.typeKey)} × ${drop.quantity}${drop.runs == null ? '' : `（拷贝 ${drop.runs} 次）`}`);

  return <article className="raid-card">
    <div className="raid-line">
      <strong>{name}</strong>
      <span>{raid.invited ? '收到邀请' : statusName}</span>
      <span className="raid-note">入口 · {systemName(raid.systemId)}</span>
      {raid.expiresAt != null && isLive(raid) && <span className="raid-note">有效至 {formatPveTime(raid.expiresAt)}</span>}
    </div>
    {!!raid.participants?.length && <div className="raid-note">
      队员 {raid.participants.map((p) => p.id === raid.leaderId ? `${p.name}（队长）` : p.name).join('、')}
    </div>}
    {status !== 'forming' && stage > 0 && <div className="raid-line">
      <span>第 {stage} 阶段{stageName && ` · ${stageName}`}</span>
      {raid.wave != null && raid.waves != null && <span>第 {raid.wave}/{raid.waves} 波</span>}
      {raid.remaining != null && <span>剩余目标 {raid.remaining}</span>}
      {status === 'active' && raid.objectiveUntil != null && <ObjectiveCountdown until={raid.objectiveUntil} />}
    </div>}
    {status === 'active' && <>
      {guidance && <p className="raid-note">{guidance}</p>}
      <div className="raid-line raid-note">
        {raid.npcShips != null && <span>随行 NPC 舰船 {raid.npcShips} 艘</span>}
        {raid.difficulty != null && <span>难度 {raid.difficulty.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 倍</span>}
      </div>
    </>}
    {(isInside(raid, location) || isLive(raid)) && <div className="raid-line"><RaidAccess {...props} /></div>}
    {reward && <div className="raid-reward raid-line">
      <strong>{reward.claimed ? '已领取首领奖励' : '首领奖励'}</strong>
      {!!drops?.length && <span>{drops.join('、')}</span>}
      {!reward.claimed && (docked
        ? <button type="button" disabled={busy} onClick={() => void run(MsgType.RaidClaim, { id })}>领取奖励</button>
        : <span className="raid-note">停靠空间站后可领取</span>)}
    </div>}
  </article>;
}

function RaidOpenForm({ data, ctx, hasLiveRaid }: { data: RaidQueryResult; ctx: RaidContext; hasLiveRaid: boolean }) {
  const { location, characterId, shipClass, busy, run } = ctx;
  const [templateKey, setTemplateKey] = useState('');
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [matches, setMatches] = useState<ContactSearchResult['results'] | null>(null);
  const [invitees, setInvitees] = useState<ContactSearchResult['results']>([]);
  const template = data.templates?.find((t) => t.key === templateKey) ?? data.templates?.[0];
  if (!template) return null;
  const maxInvitees = Math.max(0, (data.maxPlayers ?? 1) - 1);
  const keyItem = data.keyItem == null ? '坐标密钥' : itemName(data.keyItem);
  const wrongHull = shipClass != null && !template.classes.includes(shipClass);
  const unavailable = hasLiveRaid ? '当前已有开放的团队空间'
    : !location || !systems[location.systemId] || location.stationId != null ? '请在普通星系离站后开启'
    : wrongHull ? '请换乘允许的舰级后开启' : null;

  const search = async (e: FormEvent) => {
    e.preventDefault();
    if (searching || !query.trim()) return;
    setSearching(true);
    try {
      const result = await req(MsgType.ContactSearch, { name: query.trim() });
      if (result.ok) setMatches((result.payload as ContactSearchResult).results.filter((p) => p.targetType === 'character' && p.targetId !== characterId));
    } finally {
      setSearching(false);
    }
  };

  return <section className="raid-open">
    <h3>开启团队空间</h3>
    <div className="raid-line">
      <label className="raid-line">
        选择空间
        <select value={template.key} disabled={busy} onChange={(e) => setTemplateKey(e.target.value)}>
          {data.templates?.map((item) => <option key={item.key} value={item.key}>{item.name}</option>)}
        </select>
      </label>
      {data.maxPlayers != null && <span>{data.maxPlayers} 名玩家上限</span>}
      {data.maxNpcShips != null && <span>{data.maxNpcShips} 艘随行 NPC 上限</span>}
      {data.lifetimeS != null && <span>开启后有效 {Math.ceil(data.lifetimeS / 60)} 分钟</span>}
    </div>
    <p className="raid-note">允许舰级 {template.classes.map((key) => SHIP_CLASS_NAME[key] ?? key).join('、')}</p>
    {template.lockoutUntil != null && template.lockoutUntil > Date.now() && <p className="raid-note">
      首领奖励锁定至 {formatPveTime(template.lockoutUntil)}，期间可继续挑战并获得击毁赏金。
    </p>}
    <details>
      <summary>阶段与机制</summary>
      <ol>
        {template.stages.map(({ name, guidance }) => <li key={name}><strong>{name}</strong> · {guidance}</li>)}
      </ol>
    </details>
    {maxInvitees > 0 && !hasLiveRaid && <details>
      <summary>邀请队友（{invitees.length}/{maxInvitees}）</summary>
      <form className="raid-line" onSubmit={(e) => void search(e)}>
        <label className="raid-line">角色名称 <input value={query} onChange={(e) => { setQuery(e.target.value); setMatches(null); }} disabled={busy || searching} /></label>
        <button type="submit" disabled={busy || searching || !query.trim()}>查找角色</button>
      </form>
      {matches && (matches.length ? <ul className="raid-players">
        {matches.map((p) => {
          const selected = invitees.some((player) => player.targetId === p.targetId);
          return <li key={p.targetId} className="raid-line">
            <span>{p.name}</span>
            <button type="button" disabled={busy || selected || invitees.length >= maxInvitees} onClick={() => setInvitees((previous) => [...previous, p])}>
              {selected ? '已选择' : '选择'}
            </button>
          </li>;
        })}
      </ul> : <p className="raid-note">未找到可邀请的角色。</p>)}
      {!!invitees.length && <ul className="raid-players">
        {invitees.map((p) => <li key={p.targetId}>
          <button type="button" aria-label={`移除 ${p.name}`} disabled={busy} onClick={() => setInvitees((previous) => previous.filter((player) => player.targetId !== p.targetId))}>{p.name} ×</button>
        </li>)}
      </ul>}
    </details>}
    <div className="raid-line raid-open-action">
      <button type="button" title={`从当前舰船货舱扣除 1 把${keyItem}`} disabled={busy || unavailable != null}
        onClick={() => void run(MsgType.RaidOpen, { templateKey: template.key, invitees: invitees.map((p) => p.targetId) })}>
        消耗 1 把{keyItem}开启
      </button>
      {unavailable && <span className="raid-note">{unavailable}</span>}
    </div>
  </section>;
}

export function RaidContent({ data, ctx, refresh }: {
  data: RaidQueryResult;
  ctx: RaidContext;
  refresh: () => void;
}) {
  const hasLiveRaid = data.instances.some((raid) => raid.privateSystemId != null && !raid.invited && isLive(raid));
  return <div className="raid-pane">
    <div className="raid-line raid-toolbar">
      <h3>我的团队空间</h3>
      <button type="button" disabled={ctx.busy} onClick={refresh}>刷新团队空间</button>
    </div>
    {data.instances.map((raid) => (
      <RaidInstance key={raid.id} raid={raid} template={data.templates?.find((t) => t.key === raid.templateKey)} ctx={ctx} fleets={data.fleets ?? []} hasLiveRaid={hasLiveRaid} />
    ))}
    {!data.instances.length && <p className="raid-note" role="status">{PVE_TABS.raid.empty}</p>}
    <RaidOpenForm data={data} ctx={ctx} hasLiveRaid={hasLiveRaid} />
  </div>;
}

export function RaidPanel() {
  const location = useUi((s) => s.location);
  const characterId = useUi((s) => s.characterId);
  const shipId = useUi((s) => s.shipId);
  const version = useUi((s) => s.dataVersion.pve);
  const militaryVersion = useUi((s) => s.dataVersion.military);
  const [data, setData] = useState<RaidQueryResult | null>();
  const [requestId, setRequestId] = useState(0);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const refresh = () => setRequestId((id) => id + 1);
  const systemId = location?.systemId;
  const stationId = location?.stationId;

  useEffect(() => {
    let active = true;
    void conn.request(MsgType.RaidQuery).then(
      (r) => { if (active) setData(r.ok ? r.payload as RaidQueryResult : null); },
      () => { if (active) setData(null); },
    );
    return () => { active = false; };
  }, [systemId, stationId, version, militaryVersion, requestId]);

  const run: RaidCommand = async (type, payload) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const result = await conn.request(type, payload);
      if (!result.ok) {
        const reason = result.params?.reason;
        const keyItem = itemName(data?.keyItem ?? 'coordinate_key');
        const message = reason === 'raidNeedsKey' ? `当前舰船货舱里需要一把${keyItem}`
          : result.code === 'COMBAT_TIMER' ? '舰船正在跃迁、交战或被扰断，暂时无法操作团队空间'
          : typeof reason === 'string' ? FAILURE_TEXT[reason] : undefined;
        if (message) useUi.getState().toast(message);
        else showError(result);
        refresh();
        return;
      }
      setData(undefined);
      refresh();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  if (data === undefined) return <div className="pve-status" role="status">读取中…</div>;
  if (data === null) return <div className="pve-status" role="status">读取失败。<button type="button" onClick={() => { setData(undefined); refresh(); }}>重试</button></div>;
  const ship = shipId == null ? undefined : world.entities.get(shipId)?.snap;
  const shipClass = ship?.kind === 'ship' ? pack.ships[ship.typeKey]?.class : undefined;
  return <RaidContent data={data} ctx={{ location, characterId, shipClass, busy, run }} refresh={refresh} />;
}
