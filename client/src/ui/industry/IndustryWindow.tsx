import { useEffect, useRef, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { IndustryListView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { conn } from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { ColonyPanel } from './ColonyPanel';
import { clearIndustryBadge, industryErrorText } from './industryState';
import { JobQueue } from './JobQueue';
import { NewJobPanel } from './NewJobPanel';
import { ReactionTab } from './ReactionTab';
import { RefinePanel } from './RefinePanel';
import { RelicPanel } from './RelicPanel';
import { SciencePanel } from './SciencePanel';
import './industry.css';

const pack = loadConfigPack();

type Tab = 'manufacture' | 'research' | 'invention' | 'relic' | 'refine' | 'reaction' | 'colony';
const TABS: { key: Tab; label: string; later?: boolean }[] = [
  { key: 'manufacture', label: '生产' },
  { key: 'research', label: '研究' },
  { key: 'invention', label: '发明' },
  ...(pack.relic ? [{ key: 'relic' as const, label: '遗物逆向' }] : []),
  { key: 'refine', label: '精炼' },
  ...(pack.reactions ? [{ key: 'reaction' as const, label: '反应' }] : []),
  { key: 'colony', label: '殖民地' },
];

/** 工业数据（IndustryQuery = 340）：打开窗口和收到 DataChanged {industry} 时重新拉取。 */
function useIndustryList(watchInventory: boolean): { data: IndustryListView | null; error: string | null; reload: () => void } {
  const ver = useUi((s) => s.dataVersion.industry);
  const corp = useUi((s) => s.dataVersion.corp);
  const inventory = useUi((s) => watchInventory ? s.dataVersion.inventory : 0);
  const researchLevel = useUi((s) => s.skillLevels.research);
  const [data, setData] = useState<IndustryListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    void conn.request(MsgType.IndustryQuery).then((r) => {
      if (my !== seq.current) return;
      if (r.ok) {
        setData(r.payload as IndustryListView);
        setError(null);
      } else setError(industryErrorText(pack, r.code, r.params));
    });
  }, [ver, nonce, researchLevel, inventory, corp]);
  return { data, error, reload: () => setNonce((n) => n + 1) };
}

/**
 * 工业窗口（《操作与界面设计》3.11 工业行）。
 * 顶部页签 生产、研究、发明、精炼、殖民地（研究（含复制）、发明随 M4 任务 11 开放；殖民地 M5 任务 16 开放）；
 * 生产页：左侧任务队列，右侧新建任务；精炼页：左侧本站机库矿石，右侧预览。
 * 物品右键“精炼”带 windowIntent 打开精炼页并预先勾选；意图 `{ tab: 'colony', planetId }` 打开殖民地页并选中这颗星球。
 */
export function IndustryWindow() {
  const [tab, setTab] = useState<Tab>('manufacture');
  const [refineIds, setRefineIds] = useState<number[] | null>(null);
  const [colonyPlanet, setColonyPlanet] = useState<number | null>(null);
  const [targetProduct, setTargetProduct] = useState<string>();
  const intent = useUi((s) => s.windowIntent.industry);
  const list = useIndustryList(tab === 'relic');

  // 打开窗口即清除侧边菜单角标；窗口开着时角标不会再累加
  useEffect(() => clearIndustryBadge(), []);
  useEffect(() => {
    if (!intent) return;
    const it = takeWindowIntent('industry');
    if (!it) return;
    setTab(it.tab);
    setTargetProduct(it.product);
    if (it.tab === 'refine') setRefineIds(it.itemIds ?? []);
    if (it.tab === 'colony') setColonyPlanet(it.planetId ?? null);
  }, [intent]);

  return (
    <Window id="industry-m2" title="工业" def={{ x: 152, y: 56, w: 1050, h: 685 }} extra={<button onClick={() => toggleWindowKey('industry')}>×</button>}>
      <div className="ind">
        <div className="tabs ind-tabs">
          {TABS.map((t) => (
            <button
              key={t.key}
              className={tab === t.key ? 'active' : ''}
              disabled={t.later}
              title={t.later ? '后续版本' : ''}
              onClick={() => !t.later && setTab(t.key)}
            >
              {t.label}
              {t.later && <span className="later">后续版本</span>}
            </button>
          ))}
        </div>
        {tab === 'manufacture' ? (
          <div className="ind-main">
            <div className="ind-left">
              <JobQueue data={list.data} error={list.error} />
            </div>
            <div className="ind-right">
              <NewJobPanel data={list.data} onStarted={list.reload} product={targetProduct} />
            </div>
          </div>
        ) : tab === 'research' || tab === 'invention' || tab === 'relic' ? (
          <div className="ind-main">
            <div className="ind-left">
              <JobQueue data={list.data} error={list.error} science />
            </div>
            <div className="ind-right">
              {tab === 'relic' ? <RelicPanel pack={pack} data={list.data} onStarted={list.reload} />
                : <SciencePanel key={tab} mode={tab} data={list.data} onStarted={list.reload} product={targetProduct} />}
            </div>
          </div>
        ) : tab === 'reaction' && pack.reactions ? (
          <ReactionTab config={pack.reactions} product={targetProduct} />
        ) : tab === 'colony' ? (
          <ColonyPanel planetId={colonyPlanet} onPreselectUsed={() => setColonyPlanet(null)} />
        ) : (
          <RefinePanel preselect={refineIds} onPreselectUsed={() => setRefineIds(null)} />
        )}
      </div>
    </Window>
  );
}
