import { useEffect, useState } from 'react';
import type { JumpAccess, JumpBridgeLink, JumpQueryResult, JumpStructureView } from '@xj/shared/capital/types';
import { structureEntityIdOf } from '@xj/shared/formulas/structure';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { useMapUi } from '../mapState';
import { useJumpMap } from './state';

const map = loadStarMap();
const systemName = (id: number) => map.systems[id]?.name ?? String(id);
const modes: [JumpAccess, string][] = [
  ['corp', '本军团'], ['organization', '本势力或联盟'], ['authorized', '授权名单'], ['friendly', '友好名单'],
];

export function JumpLayerToggle() {
  const show = useJumpMap(s => s.showLinks);
  return <label><input type="checkbox" checked={show} onChange={e => useJumpMap.getState().show(e.target.checked)} />跳跃桥</label>;
}

let requestId = 0;
async function refreshJumpMap(): Promise<void> {
  const id = ++requestId;
  const character = useUi.getState().characterId;
  const r = await act.conn.request(MsgType.JumpQuery);
  if (requestId !== id || character !== useUi.getState().characterId) return;
  useJumpMap.setState({ result: r.ok ? r.payload as JumpQueryResult : null, viewer: character });
}

async function command(type: MsgType, payload: object): Promise<void> {
  await act.req(type, payload);
  await refreshJumpMap();
}

function accessIds(text: string): number[] {
  return text.split(/[\s,，]+/).filter(Boolean).map(Number);
}

function StructureControls({ row, paired, choices }: { row: JumpStructureView; paired: JumpBridgeLink | undefined; choices: JumpStructureView[] }) {
  const [access, setAccess] = useState(row.access);
  const [toll, setToll] = useState(String(row.toll));
  const [corps, setCorps] = useState(row.authorizedCorps.join(', '));
  const [characters, setCharacters] = useState(row.authorizedCharacters.join(', '));
  const [pair, setPair] = useState('');
  const [fuel, setFuel] = useState('');
  const bridge = row.kind === 'jumpBridge';
  const form = { structureId: row.id, access, toll: Number(toll), authorizedCorps: accessIds(corps), authorizedCharacters: accessIds(characters) };
  const valid = Number.isSafeInteger(form.toll) && form.toll >= 0 && [...form.authorizedCharacters, ...form.authorizedCorps].every(id => Number.isSafeInteger(id) && id > 0);
  return (
    <details>
      <summary>{row.name} · {systemName(row.systemId)} · {row.online ? '运行中' : '停用'}</summary>
      <div className="map-row">
        <label>使用权限 <select value={access} onChange={e => setAccess(e.target.value as JumpAccess)}>
          {modes.map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select></label>
        {bridge && <label>过桥费 <input type="number" min={0} value={toll} onChange={e => setToll(e.target.value)} /></label>}
      </div>
      {access === 'authorized' && (
        <>
          <label className="map-row">军团编号 <input value={corps} onChange={e => setCorps(e.target.value)} /></label>
          <label className="map-row">角色编号 <input value={characters} onChange={e => setCharacters(e.target.value)} /></label>
        </>
      )}
      <div className="map-btns">
        <button disabled={!valid} onClick={() => void command(MsgType.JumpStructureSettings, form)}>保存权限</button>
      </div>
      {bridge && (
        <>
          <div className="map-row">
            {paired ? <>
              已连接 {systemName(paired.to.systemId)}
              <button onClick={() => void command(MsgType.JumpBridgePair, { from: row.id, to: null })}>解除配对</button>
            </> : <>
              <select aria-label="配对目标" value={pair} onChange={e => setPair(e.target.value)}>
                <option value="">选择配对桥端</option>
                {choices.map(t => <option key={t.id} value={t.id}>{systemName(t.systemId)} · {t.name}</option>)}
              </select>
              <button disabled={!pair} onClick={() => void command(MsgType.JumpBridgePair, { from: row.id, to: Number(pair) })}>配对</button>
            </>}
          </div>
          <div className="map-row">
            氘晶 {row.fuel.toLocaleString()}
            <input aria-label="补充氘晶数量" type="number" min={1} value={fuel} onChange={e => setFuel(e.target.value)} />
            <button disabled={!Number.isSafeInteger(Number(fuel)) || Number(fuel) < 1} onClick={() => void command(MsgType.JumpBridgeFuel, { structureId: row.id, amount: Number(fuel) })}>补充</button>
          </div>
        </>
      )}
    </details>
  );
}

export function JumpPanel() {
  const [open, setOpen] = useState(false);
  const character = useUi(s => s.characterId);
  const openVersion = useJumpMap(s => s.openVersion);
  const showLinks = useJumpMap(s => s.showLinks);
  const result = useJumpMap(s => s.viewer === character ? s.result : null);
  const here = useUi(s => s.location?.systemId ?? null);
  const station = useUi(s => s.location?.stationId ?? null);
  const strategic = useUi(s => s.windows.map === 'strategic');
  const selected = useMapUi(s => s.selected);
  useEffect(() => {
    if (openVersion) setOpen(true);
  }, [openVersion]);
  useEffect(() => {
    if (!open && !showLinks) return;
    void refreshJumpMap();
    const handle = window.setInterval(() => void refreshJumpMap(), 5000);
    return () => window.clearInterval(handle);
  }, [open, showLinks, here, station, character]);
  const remote = selected != null && selected !== here;
  const beacons = (result?.beacons ?? []).filter(b => remote ? b.systemId === selected : b.systemId === here || b.canJump);
  const structureRows = result?.structures ?? [];
  const links = (result?.links ?? []).filter(l => l.from.systemId === (selected ?? here));
  const seconds = Math.max(0, Math.ceil(((result?.cooldownUntil ?? 0) - Date.now()) / 1000));
  return (
    <details className="map-sec jump-panel" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>跳跃航行</summary>
      {open && (result ? (
        <>
          {strategic && <JumpLayerToggle />}
          {result.hasBeacon && <div className="map-btns"><button onClick={() => void command(MsgType.JumpBeaconDeploy, {})}>展开跳跃信标</button></div>}
          {seconds > 0 && <div className="map-row">跳跃引擎冷却 {Math.floor(seconds / 60)} 分 {seconds % 60} 秒</div>}
          {beacons.map(b => (
            <div className="map-row" key={`${b.ref.kind}:${b.ref.id}`}>
              <span>{systemName(b.systemId)} · {b.name}{b.distanceLy ? ` · ${b.distanceLy.toFixed(2)} 光年` : ''}</span>
              {b.expiresAt != null && <span>剩余 {Math.max(0, Math.ceil((b.expiresAt - Date.now()) / 60_000))} 分</span>}
              {result.hasDrive && <button disabled={!b.canJump} onClick={() => void command(MsgType.JumpDrive, { beacon: b.ref })}>
                跳跃{b.fuel != null ? `（${b.fuel.toLocaleString()} 氘晶）` : ''}
              </button>}
            </div>
          ))}
          {links.map(l => (
            <div className="map-row" key={l.from.id}>
              <span>{l.from.name} → {systemName(l.to.systemId)}{l.from.toll ? ` · ${l.from.toll.toLocaleString()} 币` : ''}</span>
              {here === l.from.systemId && station == null && <button onClick={() => void act.warpTo(structureEntityIdOf(l.from.id), 0)}>前往桥端</button>}
              <button disabled={!l.canCross || here !== l.from.systemId || station != null} onClick={() => void command(MsgType.JumpBridgeCross, { structureId: l.from.id })}>过桥</button>
            </div>
          ))}
          {structureRows.filter(s => s.canManage).map(row => (
            <StructureControls key={row.id} row={row} paired={result.links.find(l => l.from.id === row.id)} choices={structureRows.filter(s => s.id !== row.id && s.kind === 'jumpBridge' && !result.links.some(l => l.from.id === s.id))} />
          ))}
          {!beacons.length && !links.length && !structureRows.some(s => s.canManage) && <div className="map-dim">当前视图没有可见的信标或跳跃桥</div>}
        </>
      ) : <div className="map-dim">正在读取跳跃航行数据</div>)}
    </details>
  );
}
