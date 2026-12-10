/**
 * M4 任务 4 新增的原料（配方要用的中间材料、高级行星品、先进材料、打捞物、势力特产、消耗品）和植入体。
 * 基准价按《经济与产业设计》1.6～1.9、3.3；没写的标“暂定”。
 */
import type { Faction } from './common';

export interface MaterialDef {
  key: string;
  name: string;
  volume: number;
  basePrice: number;
  icon?: string;
  note: string;
}

export function materials(): MaterialDef[] {
  return [
    // 行星中级品（1.6：400 币、1 m³）
    { key: 'coolant', name: '冷却剂', volume: 1, basePrice: 400, note: '行星中级品（1.6）' },
    { key: 'superconducting_coil', name: '超导线圈', volume: 1, basePrice: 400, note: '行星中级品；能量武器、跳跃引擎' },
    { key: 'chemical_feedstock', name: '化工原料', volume: 1, basePrice: 400, note: '行星中级品；弹药、建筑' },
    { key: 'polymer', name: '聚合物', volume: 1, basePrice: 400, note: '行星中级品；活体舰' },
    // 行星初级品（40 币、0.25 m³）
    { key: 'biomass', name: '生物质', volume: 0.25, basePrice: 40, note: '行星初级品；虫群子舰孵化、吞噬器所得' },
    // 行星高级品（6,000 币、5 m³）
    { key: 'precision_instrument', name: '精密仪器', volume: 5, basePrice: 6000, note: '行星高级品；改进型及以上制造、发明' },
    { key: 'energy_core', name: '能源核心', volume: 5, basePrice: 6000, note: '行星高级品；旗舰级制造' },
    // 简单反应中间材料（3.3）
    { key: 'carbon_fiber', name: '碳纤织材', volume: 1, basePrice: 150, note: '简单反应；改进型船体' },
    { key: 'conductive_gel', name: '导能凝胶', volume: 1, basePrice: 65, note: '简单反应；能量武器、护盾' },
    { key: 'dense_tungsten', name: '致密钨基', volume: 1, basePrice: 170, note: '简单反应；重装甲、动能武器' },
    { key: 'bio_medium', name: '生化培养基', volume: 1, basePrice: 100, note: '简单反应；活体舰' },
    // 复合反应先进材料（3.3）
    { key: 'phase_lattice', name: '相变晶格', volume: 1, basePrice: 480, note: '复合反应；先进型船体' },
    { key: 'superconducting_matrix', name: '超导基质', volume: 1, basePrice: 1130, note: '复合反应；先进型电子、相位科技' },
    { key: 'selfheal_armor', name: '自愈装甲质', volume: 1, basePrice: 770, note: '复合反应；先进型装甲' },
    { key: 'void_resonator', name: '虚晶谐振体', volume: 1, basePrice: 4300, note: '复合反应；远古科技型' },
    // 打捞物（1.7；体积暂定 0.1 m³）
    { key: 'salvage_armor_shard', name: '变形装甲残片', volume: 0.1, basePrice: 300, note: '打捞物（所有残骸）' },
    { key: 'salvage_fused_circuit', name: '熔接电路组', volume: 0.1, basePrice: 500, note: '打捞物（所有残骸）' },
    { key: 'salvage_ablated_cable', name: '烧蚀导能线缆', volume: 0.1, basePrice: 800, note: '打捞物（能量武器舰残骸）' },
    { key: 'salvage_shield_emitter', name: '护盾发射极碎片', volume: 0.1, basePrice: 800, note: '打捞物（护盾舰残骸）' },
    { key: 'salvage_thruster_remnant', name: '推进喷口残件', volume: 0.1, basePrice: 600, note: '打捞物（所有残骸）' },
    { key: 'salvage_fire_control', name: '损坏的火控单元', volume: 0.1, basePrice: 2500, note: '打捞物（巡洋舰及以上残骸）' },
    { key: 'weaver_alloy_shard', name: '织星者合金碎片', volume: 0.1, basePrice: 8000, note: '守墓者残骸、遗迹站点；远古科技型' },
    { key: 'relic_parts', name: '遗迹零件', volume: 0.1, basePrice: 5000, note: '遗迹站点；远古科技型模块（基准价暂定，规格没写）' },
    // 势力特产加工品（1.9：300 币/单位；体积暂定 0.1 m³）
    { key: 'xuantie_ingot', name: '玄铁锭', volume: 0.1, basePrice: 300, icon: '玄铁矿', note: '玄穹特产（玄铁矿精炼）；图标暂用玄铁矿' },
    { key: 'huineng_grain', name: '辉能晶粒', volume: 0.1, basePrice: 300, icon: '辉能晶', note: '曜光特产（辉能晶精炼）；图标暂用辉能晶' },
    { key: 'active_spore', name: '活性孢质', volume: 0.1, basePrice: 300, icon: '孢质', note: '奥瑟里亚特产（孢质初级加工）；图标暂用孢质' },
    { key: 'woven_silicon_wafer', name: '织构硅片', volume: 0.1, basePrice: 300, icon: '织构硅', note: '诺摩斯特产（织构硅精炼）；图标暂用织构硅' },
    // 消耗品（4.7；配方按 2.2 消耗品配比，消耗品不在 shipType / moduleType 表里，先按基准价手配）
    { key: 'scan_probe', name: '扫描探针', volume: 0.5, basePrice: 1500, note: '探针发射器消耗（可回收，寿命 2 小时）；基准价暂定' },
    { key: 'energy_cell', name: '能量电池', volume: 0.05, basePrice: 100, note: '能量注入器每次消耗一枚；基准价暂定' },
    { key: 'repair_paste', name: '维修膏', volume: 0.05, basePrice: 100, icon: '维修膏', note: '太空修复单个过热受损模块' },
    // 探索产物（1.8；按“点”计的研究数据 1 单位 = 1 点；基准价暂定，任务 3 的教程、掉落引用）
    { key: 'research_data', name: '通用研究数据', volume: 0.01, basePrice: 1000, note: '数据站点、科研开发、任务奖励；发明、遗物逆向（1 单位 = 1 点）' },
    { key: 'research_data_xuanqiong', name: '玄穹研究数据', volume: 0.01, basePrice: 2000, icon: '势力研究数据_玄穹', note: '打捞玄穹专属舰残骸等；仿制研发、融合路线；NPC 不收购' },
    { key: 'research_data_yaoguang', name: '曜光研究数据', volume: 0.01, basePrice: 2000, icon: '势力研究数据_曜光', note: '同上（曜光）' },
    { key: 'research_data_nomos', name: '诺摩斯研究数据', volume: 0.01, basePrice: 2000, icon: '势力研究数据_诺摩斯', note: '同上（诺摩斯）' },
    { key: 'research_data_oseria', name: '奥瑟里亚研究数据', volume: 0.01, basePrice: 2000, icon: '势力研究数据_奥瑟里亚', note: '同上（奥瑟里亚）' },
    { key: 'relic_damaged', name: '残损遗物', volume: 1, basePrice: 50_000, icon: '未鉴定遗物_残损', note: '未鉴定遗物（遗迹站点、守墓者首领、深空裂隙）；鉴定后用于遗物逆向；NPC 不收购' },
    { key: 'relic_intact', name: '完好遗物', volume: 1, basePrice: 250_000, icon: '未鉴定遗物_完好', note: '未鉴定遗物（四级以上）' },
    { key: 'relic_pristine', name: '精密遗物', volume: 1, basePrice: 1_500_000, icon: '未鉴定遗物_精密', note: '未鉴定遗物（五级）；还用于融合路线' },
    { key: 'decryptor_stable', name: '稳健推演芯片', volume: 0.1, basePrice: 200_000, note: '数据站点掉落；发明成功率 ×1.2，产出次数 −1（4.4）' },
    { key: 'decryptor_lean', name: '精益推演芯片', volume: 0.1, basePrice: 200_000, note: '数据站点掉落；材料效率 +2 级，成功率 ×0.9（4.4）' },
    { key: 'decryptor_mass', name: '量产推演芯片', volume: 0.1, basePrice: 200_000, note: '数据站点掉落；产出次数 +3，材料效率 −1 级，成功率 ×0.8（4.4）' },
  ];
}

/** 植入体（物品分类 implant；《舰船与装备清单》第 4 章、《成长、探索与 PvE 设计》2.1～2.3）。 */
export interface ImplantDef {
  key: string;
  name: string;
  icon: string;
  basePrice: number;
  slot: number;
  grade: 'basic' | 'refined' | 'superior';
  neuralLevel: number;
  effects: { stat: string; value: number; when?: string }[];
  set?: string;
  setBonus?: { pieces: number; effects: { stat: string; value: number; when?: string }[] };
  faction?: Faction;
  bound?: boolean;
  lostOnDeath: boolean;
  dropChance: number;
  note?: string;
}

const GRADES = [
  ['basic', '基础', 1],
  ['refined', '精制', 3],
  ['superior', '卓越', 5],
] as const;
const SLOT_ICON = ['', '学识', '战斗', '操控', '专业', '指挥', '套装核心'];
/** 外观（2.1）：玄穹、曜光机械义体（人类）；诺摩斯神经接口（接入者）；奥瑟里亚孢核共生体（附生者）。 */
const LOOK: Record<Faction, string> = { xuanqiong: '人类', yaoguang: '人类', nomos: '接入者', oseria: '附生者' };
/** 价格（2.2）：基础 8 万～30 万、精制市场 150 万～400 万、卓越 700 万以上（暂定）。 */
const PRICE: Record<string, number> = { basic: 150_000, refined: 2_500_000, superior: 7_500_000 };

export function implants(): ImplantDef[] {
  const out: ImplantDef[] = [];
  const base = (slot: number, key: string, name: string, grade: (typeof GRADES)[number], effects: ImplantDef['effects'], price?: number): ImplantDef => ({
    key: `implant_${key}_${grade[0]}`,
    name: `${grade[1]}${name}`,
    icon: `植入体_${SLOT_ICON[slot]}_人类`,
    basePrice: price ?? PRICE[grade[0]],
    slot,
    grade: grade[0],
    neuralLevel: grade[2],
    effects,
    lostOnDeath: true,
    dropChance: 0.2,
  });
  // 1 学识：明识 现实时间训练速度 +3% / +6% / +10%
  const learn = [3, 6, 10];
  GRADES.forEach((g, i) => out.push(base(1, 'mingshi', '明识', g, [{ stat: 'training.speed', value: learn[i] }], [300_000, 3_000_000, 9_000_000][i])));
  // 新手套件（2.3）：绑定，任何区域都不会丢失、不会掉落
  out.push({ ...base(1, 'mingshi', '明识（新手）', GRADES[0], [{ stat: 'training.speed', value: 3 }], 300_000), key: 'implant_mingshi_starter', bound: true, lostOnDeath: false, dropChance: 0, note: '新手套件：绑定，不会丢失' });
  // 2 战斗：准星（追踪）、疾火（射速）、破甲（伤害）× 五个武器族
  const FAM = [
    ['kin', '动能', 'kinetic'],
    ['energy', '能量', 'energy'],
    ['missile', '导弹', 'missile'],
    ['cor', '腐蚀', 'corrosive'],
    ['drone', '无人机', 'drone'],
  ] as const;
  const COMBAT = [
    ['zhunxing', '准星', 'implant.weaponTracking'],
    ['jihuo', '疾火', 'implant.weaponRateOfFire'],
    ['pojia', '破甲', 'implant.weaponDamage'],
  ] as const;
  for (const [ck, cn, stat] of COMBAT) {
    for (const [fk, fn, when] of FAM) {
      GRADES.forEach((g, i) => out.push(base(2, `${ck}_${fk}`, `${fn}${cn}`, g, [{ stat, value: [2, 4, 6][i], when }])));
    }
  }
  // 3 操控：轻舟（最大速度）、游鱼（灵活度）、坚壁（装甲值）、澄壁（护盾值）
  const HELM = [
    ['qingzhou', '轻舟', 'maxSpeed', 1],
    ['youyu', '游鱼', 'agility', -1],
    ['jianbi', '坚壁', 'armorHp', 1],
    ['chengbi', '澄壁', 'shieldHp', 1],
  ] as const;
  for (const [k, n, stat, sign] of HELM) GRADES.forEach((g, i) => out.push(base(3, k, n, g, [{ stat, value: sign * [2, 4, 6][i] }])));
  // 4 专业：矿眼（采矿产量）、巧手（制造时间）、灵犀（探测强度）、解语（破解小游戏时限）、精算（交易税）
  const PRO = [
    ['kuangyan', '矿眼', 'mining.yield', 1],
    ['qiaoshou', '巧手', 'industry.time', -1],
    ['lingxi', '灵犀', 'scan.strength', 1],
    ['jieyu', '解语', 'hacking.timeLimit', 1],
    ['jingsuan', '精算', 'market.salesTax', -1],
  ] as const;
  for (const [k, n, stat, sign] of PRO) GRADES.forEach((g, i) => out.push(base(4, k, n, g, [{ stat, value: sign * [2, 4, 6][i] }])));
  // 5 指挥：将令（自己开启的指挥链路效果）、谋略（亲自带队时一项指挥属性）
  GRADES.forEach((g, i) => out.push(base(5, 'jiangling', '将令', g, [{ stat: 'command.linkBonus', value: [1, 2, 3][i] }])));
  GRADES.forEach((g, i) => out.push(base(5, 'moulue', '谋略', g, [{ stat: 'command.attack', value: [1, 1, 2][i] }])));
  // 套装（2～5 号槽各一件套装变体 + 6 号槽核心；凑齐 3 件含核心触发套装效果）
  const SETS: { key: string; name: string; faction?: Faction; bonus: ImplantDef['effects']; parts: [number, string, ImplantDef['effects']][]; note: string }[] = [
    { key: 'tiemu', name: '铁幕', faction: 'xuanqiong', bonus: [{ stat: 'armorResist', value: 6 }], parts: [[2, '破甲', [{ stat: 'implant.weaponDamage', value: 2, when: 'kinetic' }]], [3, '坚壁', [{ stat: 'armorHp', value: 2 }]], [4, '巧手', [{ stat: 'industry.time', value: -2 }]], [5, '将令', [{ stat: 'command.linkBonus', value: 1 }]]], note: '玄穹势力商店；限玄穹效忠者' },
    { key: 'huihuan', name: '辉环', faction: 'yaoguang', bonus: [{ stat: 'shieldHp', value: 6 }], parts: [[2, '疾火', [{ stat: 'implant.weaponRateOfFire', value: 2, when: 'energy' }]], [3, '澄壁', [{ stat: 'shieldHp', value: 2 }]], [4, '灵犀', [{ stat: 'scan.strength', value: 2 }]], [5, '将令', [{ stat: 'command.linkBonus', value: 1 }]]], note: '曜光势力商店；限曜光效忠者' },
    { key: 'gongsheng', name: '共生', faction: 'oseria', bonus: [{ stat: 'armorRepair', value: 8 }, { stat: 'regenRate', value: 8 }], parts: [[2, '破甲', [{ stat: 'implant.weaponDamage', value: 2, when: 'corrosive' }]], [3, '坚壁', [{ stat: 'armorHp', value: 2 }]], [4, '矿眼', [{ stat: 'mining.yield', value: 2 }]], [5, '谋略', [{ stat: 'command.logistics', value: 1 }]]], note: '奥瑟里亚势力商店；限奥瑟里亚效忠者' },
    { key: 'tongpin', name: '同频', faction: 'nomos', bonus: [{ stat: 'lockTimeBase', value: -10 }], parts: [[2, '准星', [{ stat: 'implant.weaponTracking', value: 2, when: 'missile' }]], [3, '游鱼', [{ stat: 'agility', value: -2 }]], [4, '解语', [{ stat: 'hacking.timeLimit', value: 2 }]], [5, '谋略', [{ stat: 'command.attack', value: 1 }]]], note: '诺摩斯势力商店；限诺摩斯效忠者' },
    { key: 'zhiwen', name: '织纹', bonus: [{ stat: 'scan.strength', value: 10 }], parts: [[2, '准星', [{ stat: 'implant.weaponTracking', value: 2, when: 'kinetic' }]], [3, '轻舟', [{ stat: 'maxSpeed', value: 2 }]], [4, '灵犀', [{ stat: 'scan.strength', value: 2 }]], [5, '将令', [{ stat: 'command.linkBonus', value: 1 }]]], note: '遗迹站点、深层裂隙掉落' },
    { key: 'shouwang', name: '守望', bonus: [{ stat: 'alignTime', value: -8 }], parts: [[2, '疾火', [{ stat: 'implant.weaponRateOfFire', value: 2, when: 'missile' }]], [3, '游鱼', [{ stat: 'agility', value: -2 }]], [4, '精算', [{ stat: 'market.salesTax', value: -2 }]], [5, '谋略', [{ stat: 'command.mobility', value: 1 }]]], note: '团队空间掉落' },
  ];
  for (const st of SETS) {
    const look = st.faction ? LOOK[st.faction] : '人类';
    for (const [slot, part, eff] of st.parts) {
      out.push({
        key: `implant_set_${st.key}_${slot}`,
        name: `${st.name}·${part}`,
        icon: `植入体_${SLOT_ICON[slot]}_${look}`,
        basePrice: 7_500_000,
        slot,
        grade: 'refined',
        neuralLevel: 3,
        effects: eff,
        set: st.key,
        ...(st.faction ? { faction: st.faction } : {}),
        lostOnDeath: true,
        dropChance: 0.2,
        note: st.note,
      });
    }
    out.push({
      key: `implant_set_${st.key}_core`,
      name: `${st.name}·核心`,
      icon: `植入体_套装核心_${look}`,
      basePrice: 10_000_000,
      slot: 6,
      grade: 'refined',
      neuralLevel: 3,
      effects: st.bonus.map((e) => ({ ...e, value: e.value / 3 })),
      set: st.key,
      setBonus: { pieces: 3, effects: st.bonus },
      ...(st.faction ? { faction: st.faction } : {}),
      lostOnDeath: true,
      dropChance: 0.2,
      note: `${st.note}；单件效果较弱，凑齐 3 件（含核心）触发套装效果`,
    });
  }
  return out;
}
