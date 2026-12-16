import { lazy, Suspense, useEffect, type CSSProperties } from 'react';
import { startGame, conn } from './game/actions';
import { MsgType } from '@xj/shared/protocol/messages';
import { startInterfaceSettings } from './game/interfaceSettings';
import { watchVisibleShips } from './game/overviewDetails';
import { HelpWindow, FlightHints, MaintenanceNotice } from './ui/settings/FlightHelp';
import { useDesktop } from './state/desktop';
import { WindowAccessories } from './ui/Window';
import { AcquisitionLayer } from './ui/acquisition/AcquisitionLayer';
import { clearGroup, refreshGroup, usePlayerGroup } from './game/playerGroups';
import * as api from './net/api';
import { useUi } from './state/store';
import { focusSquadrons, GameView, orderCommandToWorld, panCommandCamera } from './scene/GameView';
import { loadManifest } from './scene/assets';
import { ContextMenu, DamageAlert, FleetQuickBar, LockedTargets, Notifications, Overview, PendingIndicator, SelectedItem, ShipHud, Toasts } from './ui/captainUi';
import { BattleBar, CommandPanel, SquadList } from './ui/commandUi';
import { TacticalMinimap } from './ui/command/TacticalMinimap';
import { DevPanel } from './dev/DevPanel';
import { AuthPage } from './ui/auth/AuthPage';
import { CharacterCreate } from './ui/auth/CharacterCreate';
import { SideMenu } from './ui/SideMenu';
import { ArrivalBanner, JumpTransition, StatusEffects, SystemInfoBar } from './ui/travelUi';
import { MissionTracker } from './ui/missions/MissionTracker';
import { NotifyBell } from './ui/notify/NotifyBell';
import { OfflineSummaryCard } from './ui/notify/OfflineSummary';
import { consumeUrlGoto } from './ui/notify/goto';
import { WreckPanel } from './ui/WreckPanel';
import { SecurityControls } from './ui/security/SecurityControls';
import { LazyWindow } from './ui/LazyWindow';
import { useCommunications } from './ui/communications/state';
import { MobileDockBar, useIsMobileOps } from './ui/mobile/MobileDockBar';

/** 窗口与重型视图按需加载（首次打开时下载对应代码，减小首屏脚本解析耗时）。 */
const StationView = lazy(() => import('./ui/station/StationView').then((m) => ({ default: m.StationView })));
const MapView = lazy(() => import('./map/MapView').then((m) => ({ default: m.MapView })));
const InventoryWindow = lazy(() => import('./ui/inventory/InventoryWindow').then((m) => ({ default: m.InventoryWindow })));
const AssetsWindow = lazy(() => import('./ui/inventory/AssetsWindow').then((m) => ({ default: m.AssetsWindow })));
const FittingWindow = lazy(() => import('./ui/fitting/FittingWindow').then((m) => ({ default: m.FittingWindow })));
const MarketWindow = lazy(() => import('./ui/market/MarketWindow').then((m) => ({ default: m.MarketWindow })));
const IndustryWindow = lazy(() => import('./ui/industry/IndustryWindow').then((m) => ({ default: m.IndustryWindow })));
const ContractWindow = lazy(() => import('./ui/contract/ContractWindow').then((m) => ({ default: m.ContractWindow })));
const WalletWindow = lazy(() => import('./ui/wallet/WalletWindow').then((m) => ({ default: m.WalletWindow })));
const MilitaryWindow = lazy(() => import('./ui/military/MilitaryWindow').then((m) => ({ default: m.MilitaryWindow })));
const BattleReportWindow = lazy(() => import('./ui/battle/BattleReportWindow').then((m) => ({ default: m.BattleReportWindow })));
const SkillsWindow = lazy(() => import('./ui/skills/SkillsWindow').then((m) => ({ default: m.SkillsWindow })));
const FactionWindow = lazy(() => import('./ui/faction/FactionWindow').then((m) => ({ default: m.FactionWindow })));
const CorpWindow = lazy(() => import('./ui/corp/CorpWindow').then((m) => ({ default: m.CorpWindow })));
const MissionsWindow = lazy(() => import('./ui/missions/MissionsWindow').then((m) => ({ default: m.MissionsWindow })));
const ExplorationWindow = lazy(() => import('./ui/exploration/ExplorationWindow').then((m) => ({ default: m.ExplorationWindow })));
const PveWindow = lazy(() => import('./ui/pve/PveWindow').then((m) => ({ default: m.PveWindow })));
const ContactsWindow = lazy(() => import('./ui/contacts/ContactsWindow').then((m) => ({ default: m.ContactsWindow })));
const PlayerGroupWindow = lazy(() => import('./ui/group/PlayerGroupWindow').then((m) => ({ default: m.PlayerGroupWindow })));
const BookmarksWindow = lazy(() => import('./ui/bookmarks/BookmarksWindow').then((m) => ({ default: m.BookmarksWindow })));
const ChatWindow = lazy(() => import('./ui/communications/ChatWindow').then((m) => ({ default: m.ChatWindow })));
const MailWindow = lazy(() => import('./ui/communications/MailWindow').then((m) => ({ default: m.MailWindow })));
const TerritoryWindow = lazy(() => import('./ui/territory/TerritoryWindow').then((m) => ({ default: m.TerritoryWindow })));
const StructureWindow = lazy(() => import('./ui/structure/StructureWindow').then((m) => ({ default: m.StructureWindow })));
const NotificationCenter = lazy(() => import('./ui/notify/NotificationCenter').then((m) => ({ default: m.NotificationCenter })));
const KeybindsWindow = lazy(() => import('./ui/settings/KeybindsWindow').then((m) => ({ default: m.KeybindsWindow })));
const KeyTest = lazy(() => import('./dev/KeyTest').then((m) => ({ default: m.KeyTest })));
// 开发用场景压测（?bench=100&quality=low，不连服务器），见 dev/SceneBench
const SceneBench = lazy(() => import('./dev/SceneBench').then((m) => ({ default: m.SceneBench })));

function Game() {
  const interfaceScale = useDesktop((s) => s.prefs.scale);
  const accent=useDesktop(s=>s.accent),reduced=useDesktop(s=>s.prefs.reducedMotion);
  const factionVersion=useUi(s=>s.dataVersion.faction);
  const nationVersion=useUi(s=>s.m6Version.nation);
  const charId = useUi((s) => s.characterId);
  const viewMode = useUi((s) => s.view);
  const hide = useUi((s) => s.hideUi);
  const mobileOps = useIsMobileOps();
  const phase = useUi((s) => s.phase);
  useEffect(() => {
    if (phase !== 'game') return;
    // 仅取消浏览器原生菜单，保留场景、窗口及物品各自的右键处理。
    const suppress = (event: MouseEvent) => event.preventDefault();
    document.addEventListener('contextmenu', suppress, true);
    return () => document.removeEventListener('contextmenu', suppress, true);
  }, [phase]);
  useEffect(()=>{
    if(phase!=='game'||!charId)return;
    let current=true;
    const update=()=>void conn.request(MsgType.InterfaceContext).then(r=>{
      if(current&&r.ok)useDesktop.setState(r.payload as {openedAt:number|null;accent:string});
    });
    update();
    return ()=>{current=false;};
  },[phase,charId,factionVersion,nationVersion]);
  useEffect(() => {
    if(phase==='game' && charId) return startInterfaceSettings(charId);
  },[phase,charId]);
  const groupLocation = useUi((s) => s.location?.systemId);
  useEffect(() => {
    if (phase !== 'game') return;
    void refreshGroup();
    const timer = window.setInterval(() => { if (usePlayerGroup.getState().group) void refreshGroup(); }, 5000);
    return () => { window.clearInterval(timer); clearGroup(); };
  }, [phase, groupLocation]);
  const reason = useUi((s) => s.disconnectReason);
  const docked = useUi((s) => s.location?.stationId != null);
  // 游戏中刷新或关闭页面前确认（《操作与界面设计》1.8、9.6）：离开按掉线处理
  useEffect(() => {
    if (phase !== 'game') return;
    const confirmLeave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', confirmLeave);
    return () => window.removeEventListener('beforeunload', confirmLeave);
  }, [phase]);
  useEffect(()=>{
    if(phase==='game'&&!docked&&groupLocation!=null)return watchVisibleShips();
  },[phase,docked,groupLocation]);
  const windows = useUi((s) => s.windows);
  const detachedChat = useCommunications((s) => s.detached.length > 0);
  // M6 任务 15：邮件 / 推送链接带的 ?goto= 在进入游戏后跳转一次
  useEffect(() => {
    if (phase === 'game') consumeUrlGoto();
  }, [phase]);
  return (
    <>
      <GameView />
      {!hide && (
        <div className={'ui-root'+(reduced?' reduced-motion':'')+(mobileOps?' mobile-ops':'')} style={{'--faction-accent':accent,zoom:interfaceScale,width:`calc(100vw / ${interfaceScale})`,height:`calc(100vh / ${interfaceScale})`} as CSSProperties}>
          <WindowAccessories />
          {phase === 'game' && <AcquisitionLayer key={`sources-${charId}`} />}
          <MaintenanceNotice/>
          {windows.help&&<HelpWindow/>}
          {phase==='game'&&<FlightHints key={charId}/>}
          <SideMenu />
          {!windows.map && <div className="flight-brief">
            <SystemInfoBar />
            {viewMode !== 'command' && <MissionTracker />}
          </div>}
          {windows.map ? null : docked && viewMode === 'captain' ? (
            <Suspense fallback={null}><StationView /></Suspense>
          ) : viewMode === 'captain' ? (
            <>
              <LockedTargets />
              <FleetQuickBar />
              <SelectedItem />
              <WreckPanel />
              <Overview />
              <ShipHud status={<StatusEffects />}/>
            </>
          ) : (
            <>
              <BattleBar onFocus={focusSquadrons} />
              <SquadList onFocus={focusSquadrons} />
              <CommandPanel onFocus={focusSquadrons} />
              <TacticalMinimap onPanTo={panCommandCamera} onOrderTo={orderCommandToWorld} />
            </>
          )}
          <LazyWindow show={windows.inventory}>
            <InventoryWindow />
          </LazyWindow>
          <LazyWindow show={windows.assets}>
            <AssetsWindow />
          </LazyWindow>
          <LazyWindow show={windows.fitting}>
            <FittingWindow />
          </LazyWindow>
          <LazyWindow show={windows.market}>
            <MarketWindow />
          </LazyWindow>
          <LazyWindow show={windows.industry}>
            <IndustryWindow />
          </LazyWindow>
          <LazyWindow show={windows.contracts}>
            <ContractWindow />
          </LazyWindow>
          <LazyWindow show={windows.wallet}>
            <WalletWindow />
          </LazyWindow>
          <LazyWindow show={windows.military}>
            <MilitaryWindow />
          </LazyWindow>
          <LazyWindow show={windows.skills}>
            <SkillsWindow />
          </LazyWindow>
          <LazyWindow show={windows.faction}>
            <FactionWindow />
          </LazyWindow>
          <LazyWindow show={windows.corp}>
            <CorpWindow />
          </LazyWindow>
          <LazyWindow show={windows.missions}>
            <MissionsWindow />
          </LazyWindow>
          <LazyWindow show={windows.exploration}>
            <ExplorationWindow />
          </LazyWindow>
          <LazyWindow show={windows.pve}>
            <PveWindow />
          </LazyWindow>
          <LazyWindow show={windows.group}><PlayerGroupWindow /></LazyWindow>
          <LazyWindow show={windows.contacts}>
            <ContactsWindow />
          </LazyWindow>
          <LazyWindow show={windows.bookmarks}>
            <BookmarksWindow />
          </LazyWindow>
          <LazyWindow show={windows.chat || detachedChat}>
            <ChatWindow />
          </LazyWindow>
          <LazyWindow show={windows.mail}>
            <MailWindow />
          </LazyWindow>
          <LazyWindow show={windows.battleReports}>
            <BattleReportWindow />
          </LazyWindow>
          <LazyWindow show={windows.territory}>
            <TerritoryWindow />
          </LazyWindow>
          <LazyWindow show={windows.structure}>
            <StructureWindow />
          </LazyWindow>
          <LazyWindow show={windows.notifications}>
            <NotificationCenter />
          </LazyWindow>
          <LazyWindow show={windows.settings}>
            <KeybindsWindow />
          </LazyWindow>
          <LazyWindow show={windows.map != null}>
            <MapView />
          </LazyWindow>
          <PendingIndicator />
          <ArrivalBanner />
          <Toasts />
          {phase === 'game' && !docked && <DamageAlert />}
          <Notifications />
          <NotifyBell />
          {!windows.map && phase === 'game' && <SecurityControls />}
          {!windows.map && phase === 'game' && <MobileDockBar />}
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
    const [, m] = await Promise.all([loadManifest(), api.me()]);
    if (!m) return useUi.getState().set({ phase: 'login' });
    if (!m.character) return useUi.getState().set({ phase: 'character' });
    useUi.getState().set({ originFaction: m.character.faction, portrait:m.character.portrait });
    try {
      await startGame();
    } catch (e) {
      useUi.getState().toast((e as Error).message);
      useUi.getState().set({ phase: 'login' });
    }
  };
  useEffect(() => {
    // 只在页面首次加载时执行（开发时热更新会重新挂载组件，不能再连一次）
    if (location.search.includes('keytest') || location.search.includes('bench=') || (window as unknown as { __xjBooted?: boolean }).__xjBooted) return;
    (window as unknown as { __xjBooted?: boolean }).__xjBooted = true;
    void boot();
  }, []);
  if (location.search.includes('bench='))
    return (
      <Suspense fallback={null}>
        <SceneBench />
      </Suspense>
    );
  if (location.search.includes('keytest'))
    return (
      <Suspense fallback={null}>
        <KeyTest />
      </Suspense>
    );
  if (phase === 'login') return <AuthPage onLoggedIn={() => void boot()} />;
  if (phase === 'character') return <CharacterCreate onCreated={() => void boot()} />;
  if (phase === 'connecting') return <div className="login">连接中…</div>;
  return <Game />;
}
