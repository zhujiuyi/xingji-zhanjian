import { useEffect, useState } from 'react';
import type { ContractView } from '@xj/shared/econ/types';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { BountyTab } from './BountyTab';
import { ContractDetail } from './ContractDetail';
import { ContractList } from './ContractList';
import { CreateWizard } from './CreateWizard';
import { FreightPanel } from './FreightPanel';
import { EmploymentPanel } from './EmploymentPanel';
import './contract.css';

type Tab = 'mine' | 'available' | 'create' | 'bounty' | 'freight' | 'employment';
const TABS: { key: Tab; label: string }[] = [
  { key: 'mine', label: '我的合同' },
  { key: 'available', label: '可接合同' },
  { key: 'create', label: '创建' },
  { key: 'bounty', label: '悬赏' },
  { key: 'freight', label: 'NPC 货运' },
  { key: 'employment', label: '雇佣' },
];

/**
 * 合同窗口（《操作与界面设计》3.11 合同行，《系统流程补遗》4.4：860×600）：
 * 页签 我的合同、可接合同（按类型筛选）、创建（三步向导）、悬赏。点列表行打开详情（接受、出价、完成、宣告失败、取消）。
 * 物品右键“创建合同”带入的物品（windowIntent.contracts）直接进入创建向导。
 */
export function ContractWindow() {
  const [tab, setTab] = useState<Tab>('mine');
  const [detail, setDetail] = useState<ContractView | null>(null);
  /** 创建向导的初始物品和重置序号（物品右键再次带入时重建向导） */
  const [wizard, setWizard] = useState<{ key: number; itemIds: number[] }>({ key: 0, itemIds: [] });
  const intent = useUi((s) => s.windowIntent.contracts);

  useEffect(() => {
    if (!intent) return;
    const it = takeWindowIntent('contracts');
    if (it?.tab) {
      setDetail(null);
      setTab(it.tab);
    }
    if (it?.createWithItemIds) {
      setWizard((w) => ({ key: w.key + 1, itemIds: it.createWithItemIds ?? [] }));
      setDetail(null);
      setTab('create');
    }
  }, [intent]);

  /** 列表刷新后，打开中的详情换成最新数据。 */
  const onLoaded = (list: ContractView[]) => {
    setDetail((d) => (d ? (list.find((c) => c.id === d.id) ?? d) : d));
  };

  return (
    <Window id="contracts-m2" title="合同" def={{ x: 180, y: 90, w: 860, h: 600 }} extra={<button onClick={() => toggleWindowKey('contracts')}>×</button>}>
      <div className="ctr">
        <div className="tabs ctr-tabs">
          {TABS.map((t) => (
            <button
              key={t.key}
              className={tab === t.key ? 'active' : ''}
              onClick={() => {
                setTab(t.key);
                setDetail(null);
              }}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="ctr-body">
          {(tab === 'mine' || tab === 'available') &&
            (detail ? (
              <ContractDetail contract={detail} onBack={() => setDetail(null)} onChanged={setDetail} />
            ) : (
              <ContractList key={tab} scope={tab} onOpen={setDetail} onLoaded={onLoaded} />
            ))}
          {tab === 'create' && (
            <CreateWizard
              key={wizard.key}
              initialItemIds={wizard.itemIds}
              onCreated={(c) => {
                setTab('mine');
                setDetail(c);
              }}
            />
          )}
          {tab === 'bounty' && <BountyTab />}
          {tab === 'freight' && <FreightPanel />}
          {tab === 'employment' && <EmploymentPanel onCreated={(contract) => { setTab('mine'); setDetail(contract); }} />}
        </div>
      </div>
    </Window>
  );
}
