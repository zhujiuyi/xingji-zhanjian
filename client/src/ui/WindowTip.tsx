import { useEffect, useState } from 'react';
import { useUi } from '../state/store';

const tips: Record<string, string> = {
  'inventory-m1': '拉动堆叠物品可以在机库和舰船货舱之间转移。右键可以拆分或查看详情。',
  'assets-m1': '选择空间站可以查看你分散存放的舰船与货物。',
  'fitting-m1': '把机库里的模块拖到对应槽位。先检查装配所需的技能、能源和 CPU。',
  'skills-m4': '把要学的技能加入队列。储备训练点可以用来加快队首技能。',
  'market-m2': '市场以星域分区。买入后，货物仍在卖方空间站。',
  'industry-m2': '材料和蓝图需要放在同一个空间站。完工后到该站机库取货。',
  'exploration-m4': '用全向扫描寻找信号，再布置探针，把信号定位到 100% 后才能前往。',
  'missions-m4': '在停靠站找代理人接任务。选中“追踪”后，航行时能看到当前目标。',
  'military-m3': '在有船坞的 NPC 空间站雇佣舰船。首日租金立刻结算，之后按天付费。',
  'faction-m4': '累计贡献决定爵位。兑换物资和舰船花的是可用贡献。',
  'corp-m4': '军团可设置成员权限、仓库和贡献池。查看贡献池资金来源再分配物资。',
  'contracts-m2': '接受运输委托后，要把密封货箱放到终点站机库，再点击完成。',
  'structure-m5': '先确认星球的建造权限，再部署套件。建成后要定期补充燃料。',
  'wallet-m2': '钱包流水记录每笔收入、税费和托管变动。可以按账目类型查询。',
  'notify-m6': '点击通知可以跳到对应的舰队、任务或星系。',
  'bookmarks': '可以保存地点，稍后从书签选取目标位置。',
  'chat-m7': '先选频道再发消息。裂隙本地只显示发过言的角色。',
  'contacts-m4': '给角色或军团标记友好、敌对，方便在总览识别。',
  'battle-m3': '打开战报可以查看当时的舰队组成、战斗过程和损失。',
  'pve': '选中异常可查看位置。跃迁前先确认威胁等级与舰船装配。',
};

export function WindowTip({ id, visible }: { id: string; visible: boolean }) {
  const character = useUi((s) => s.characterId);
  const [show, setShow] = useState(false);
  const tip = tips[id];
  useEffect(() => {
    if (!tip || !visible || character == null) return;
    const key = `xj.first-window.${character}.${id}`;
    try {
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, 'seen');
    } catch {
      // 本地存储不可用时，本次窗口仍可显示和关闭提示。
    }
    setShow(true);
  }, [character, id, tip, visible]);
  if (!tip || !visible || !show) return null;
  return <aside role="status" style={{ position: 'absolute', zIndex: 2, right: 12, top: 38, width: 'min(310px, calc(100% - 24px))',
    padding: '10px 12px', background: 'var(--panel, #171f2a)', border: '1px solid var(--accent)', boxShadow: '0 4px 16px #0008' }}>
    <div>{tip}</div>
    <button style={{ marginTop: 6 }} onClick={() => setShow(false)}>知道了</button>
  </aside>;
}
