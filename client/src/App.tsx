import { useEffect } from 'react';
import { add, scale, sub } from '@xj/shared/math/vec3';
import { startGame } from './game/actions';
import * as api from './net/api';
import { renderPos } from './net/prediction';
import { useUi } from './state/store';
import { world } from './state/world';
import { GameView, view } from './scene/GameView';
import { loadManifest } from './scene/assets';
import { ContextMenu, FleetQuickBar, LockedTargets, Notifications, Overview, PendingIndicator, SelectedItem, ShipHud, Toasts } from './ui/captainUi';
import { BattleBar, CommandPanel, SquadList } from './ui/commandUi';
import { DevPanel } from './dev/DevPanel';
import { KeyTest } from './dev/KeyTest';
import { AuthPage } from './ui/auth/AuthPage';
import { CharacterCreate } from './ui/auth/CharacterCreate';
import { SideMenu } from './ui/SideMenu';
import { StationView } from './ui/station/StationView';
import { ArrivalBanner, JumpTransition, StatusEffects, SystemInfoBar } from './ui/travelUi';
import { InventoryWindow } from './ui/inventory/InventoryWindow';
import { AssetsWindow } from './ui/inventory/AssetsWindow';
import { FittingWindow } from './ui/fitting/FittingWindow';
import { MapView } from './map/MapView';
import { MarketWindow } from './ui/market/MarketWindow';
import { IndustryWindow } from './ui/industry/IndustryWindow';
import { ContractWindow } from './ui/contract/ContractWindow';
import { WalletWindow } from './ui/wallet/WalletWindow';
import { MilitaryWindow } from './ui/military/MilitaryWindow';
import { BattleReportWindow } from './ui/battle/BattleReportWindow';
import { SkillsWindow } from './ui/skills/SkillsWindow';
import { FactionWindow } from './ui/faction/FactionWindow';
import { CorpWindow } from './ui/corp/CorpWindow';
import { MissionsWindow } from './ui/missions/MissionsWindow';
import { MissionTracker } from './ui/missions/MissionTracker';
import { ExplorationWindow } from './ui/exploration/ExplorationWindow';
import { PveWindow } from './ui/pve/PveWindow';
import { ContactsWindow } from './ui/contacts/ContactsWindow';
import { ChatWindow } from './ui/communications/ChatWindow';
import { MailWindow } from './ui/communications/MailWindow';
import { TerritoryWindow } from './ui/territory/TerritoryWindow';
import { StructureWindow } from './ui/structure/StructureWindow';
import { NotifyBell } from './ui/notify/NotifyBell';
import { NotificationCenter } from './ui/notify/NotificationCenter';
import { OfflineSummaryCard } from './ui/notify/OfflineSummary';
import { consumeUrlGoto } from './ui/notify/goto';
import { WreckPanel } from './ui/WreckPanel';
import { SecurityControls } from './ui/security/SecurityControls';

function focusSquadrons(ids: number[]) {
  const ships = useUi
    .getState()
    .squadrons.filter((s) => ids.includes(s.id))
    .flatMap((s) => s.shipIds)
    .map((id) => world.entities.get(id))
    .filter((e) => !!e);
  const me = world.me();
  if (!ships.length || !me) return;
  let c = { x: 0, y: 0, z: 0 };
  for (const e of ships) c = add(c, renderPos(e!.pred));
  view.camera.cmdPan = sub(scale(c, 1 / ships.length), renderPos(me.pred));
}

function Game() {
  const viewMode = useUi((s) => s.view);
  const hide = useUi((s) => s.hideUi);
  const phase = useUi((s) => s.phase);
  const reason = useUi((s) => s.disconnectReason);
  const docked = useUi((s) => s.location?.stationId != null);
  const windows = useUi((s) => s.windows);
  // M6 任务 15：邮件 / 推送链接带的 ?goto= 在进入游戏后跳转一次
  useEffect(() => {
    if (phase === 'game') consumeUrlGoto();
  }, [phase]);
  return (
    <>
      <GameView />
      {!hide && (
        <div className="ui-root">
          <SideMenu />
          <SystemInfoBar />
          {windows.map ? null : docked ? (
            <StationView />
          ) : viewMode === 'captain' ? (
            <>
              <LockedTargets />
              <FleetQuickBar />
              <SelectedItem />
              <WreckPanel />
              <Overview />
              <ShipHud />
              <StatusEffects />
            </>
          ) : (
            <>
              <BattleBar />
              <SquadList onFocus={focusSquadrons} />
              <CommandPanel />
            </>
          )}
          {windows.inventory && <InventoryWindow />}
          {windows.assets && <AssetsWindow />}
          {windows.fitting && <FittingWindow />}
          {windows.market && <MarketWindow />}
          {windows.industry && <IndustryWindow />}
          {windows.contracts && <ContractWindow />}
          {windows.wallet && <WalletWindow />}
          {windows.military && <MilitaryWindow />}
          {windows.skills && <SkillsWindow />}
          {windows.faction && <FactionWindow />}
          {windows.corp && <CorpWindow />}
          {windows.missions && <MissionsWindow />}
          {windows.map ? null : <MissionTracker />}
          {windows.exploration && <ExplorationWindow />}
          {windows.pve && <PveWindow />}
          {windows.contacts && <ContactsWindow />}
          {windows.chat && <ChatWindow />}
          {windows.mail && <MailWindow />}
          {windows.battleReports && <BattleReportWindow />}
          {windows.territory && <TerritoryWindow />}
          {windows.structure && <StructureWindow />}
          {windows.notifications && <NotificationCenter />}
          <MapView />
          <PendingIndicator />
          <ArrivalBanner />
          <Toasts />
          <Notifications />
          <NotifyBell />
          {!windows.map && phase === 'game' && <SecurityControls />}
          <OfflineSummaryCard />
          <ContextMenu />
          <DevPanel />
          <JumpTransition />
        </div>
      )}
      {phase === 'disconnected' && (
        <div className="disc">
          <div>{reason}</div>
          <button onClick={() => location.reload()}>重新连接</button>
        </div>
      )}
    </>
  );
}

/** 入口：查询会话 → 登录 / 注册 → 建角色 → 连接游戏。 */
export function App() {
  const phase = useUi((s) => s.phase);
  const boot = async () => {
    await loadManifest();
    const m = await api.me();
    if (!m) return useUi.getState().set({ phase: 'login' });
    if (!m.character) return useUi.getState().set({ phase: 'character' });
    useUi.getState().set({ originFaction: m.character.faction });
    try {
      await startGame();
    } catch (e) {
      useUi.getState().toast((e as Error).message);
      useUi.getState().set({ phase: 'login' });
    }
  };
  useEffect(() => {
    // 只在页面首次加载时执行（开发时热更新会重新挂载组件，不能再连一次）
    if (location.search.includes('keytest') || (window as unknown as { __xjBooted?: boolean }).__xjBooted) return;
    (window as unknown as { __xjBooted?: boolean }).__xjBooted = true;
    void boot();
  }, []);
  if (location.search.includes('keytest')) return <KeyTest />;
  if (phase === 'login') return <AuthPage onLoggedIn={() => void boot()} />;
  if (phase === 'character') return <CharacterCreate onCreated={() => void boot()} />;
  if (phase === 'connecting') return <div className="login">连接中…</div>;
  return <Game />;
}
