import { designKey, productionPlan } from '@xj/shared/tech/spec';
import { FACTION_NAME, type ConfigPack, type FactionKey } from '@xj/shared/config/types';
import { blueprintKeyOf, inventionTargets } from '@xj/shared/formulas/science';
import { AGENT_DEPT_NAME } from '@xj/shared/faction/types';
import { ROOKIE_ROUTES } from '@xj/shared/missions/learning';
import { ORE_MIX, type OreBand } from '@xj/shared/resource/oreMix';

export type GuidePage =
  | 'manufacture'
  | 'invention'
  | 'relic'
  | 'refine'
  | 'reaction'
  | 'colony'
  | 'shop'
  | 'politics'
  | 'rank'
  | 'skills'
  | 'exploration'
  | 'tutorial'
  | 'agents'
  | 'pve'
  | 'worldEvent'
  | 'contracts'
  | 'inventory'
  | 'learning'
  | 'nation'
  | 'raid'
  | 'appearance';

export interface SourceHint {
  title: string;
  detail: string;
  page?: GuidePage;
  /** 点击后能继续查看上游物品。 */
  related?: string[];
}

const bands: Record<string, string> = { high: '高安', low: '低安', null: '无安', rift: '裂隙' };
const planets: Record<string, string> = {
  terran: '类地',
  ocean: '海洋',
  desert: '荒漠',
  rock: '岩石',
  ice: '冰封',
  lava: '熔岩',
  gas: '气态',
  storm: '风暴',
};
const amount = (n: number) => n.toLocaleString('zh-CN');

const FACTION_SPECIAL_MATERIALS: Record<string, { faction: FactionKey; desc: string }> = {
  xuantie_ingot: {
    faction: 'xuanqiong',
    desc: '玄穹帝国特产工业材料，由玄穹星域军工体系供应。可在玄穹核心星域与万象港的 NPC 商行或玩家区域市场采购。',
  },
  huineng_grain: {
    faction: 'yaoguang',
    desc: '曜光联邦特产能源结晶材料，由曜光星域商行体系供应。可在曜光核心星域与万象港的 NPC 商行或玩家区域市场采购。',
  },
  woven_silicon_wafer: {
    faction: 'nomos',
    desc: '诺摩斯教团特产精密硅基晶片，由诺摩斯星域商行体系供应。可在诺摩斯核心星域与万象港的 NPC 商行或玩家区域市场采购。',
  },
};

const PAINT_VOUCHER_FACTION: Record<string, FactionKey> = {
  paint_voucher_xuanqiong: 'xuanqiong',
  paint_voucher_yaoguang: 'yaoguang',
  paint_voucher_nomos: 'nomos',
  paint_voucher_oseria: 'oseria',
};

const IMPLANT_SET_NAME: Record<string, string> = {
  tiemu: '铁幕',
  huihuan: '回环',
  gongsheng: '共生',
  tongpin: '同频',
  zhiwen: '织纹',
  shouwang: '守望',
};

export function supplyRecipe(p: ConfigPack, k: string) {
  const t = p.items[k]?.tech;
  if (t) {
    const r = p.recipes[t.design];
    return {
      ...r,
      inputs: productionPlan(p, t.design, t.quality, 1, r.inputs, 0).materials,
      tab: 'manufacture' as const,
      blueprint: blueprintKeyOf(p, t.design),
    };
  }
  const recipe = p.recipes[k];
  if (recipe) return { ...recipe, tab: 'manufacture' as const, blueprint: blueprintKeyOf(p, k) };
  const reaction = p.reactions?.recipes[k];
  if (reaction) return { ...reaction, tab: 'reaction' as const, blueprint: null };
  const colony = p.planetaryRecipes[k];
  if (colony) return { ...colony, tab: 'colony' as const, blueprint: null };
  return null;
}

/** 经营目录只说明规则，当前是否有货由卖单决定。 */
export function npcSupply(p: ConfigPack, key: string) {
  const sale = p.npcMarket[key],
    it = p.items[key];
  if (!it?.tradable || !sale || sale.buyOnly || sale.quantity <= 0 || it.npcTrade !== 'buySell') return null;
  return sale.hubs === 'core' ? '首都星域和万象星域的 NPC 商行' : '设有 NPC 商行的星域';
}

export function sourceHints(p: ConfigPack, key: string): SourceHint[] {
  const it = p.items[key],
    hints: SourceHint[] = [];
  if (!it) return hints;
  const title = (k: string) => p.names[k] ?? k;
  const name = title(key);
  const product = it.blueprintOf;
  if (key.startsWith('archive_')) {
    return [{ title: '遗物逆向', detail: '鉴定遗物并逆向同类遗物，成功后随远古蓝图一并获得。', page: 'relic' }];
  }
  const tier = product && p.items[product]?.tech;
  if (tier && tier.tier > 1) {
    const prior = designKey(tier.series, tier.tier - 1);
    return [
      {
        title: '工业 · 发明',
        detail: '用「' + title(prior) + '」蓝图拷贝和研究材料发明。' + (tier.tier === 5 ? '需要对应类别的逆向档案。' : ''),
        page: 'invention',
        related: p.items[prior + '_bpo'] ? [prior + '_bpo'] : [],
      },
    ];
  }
  if (it.tech && it.tech.quality >= 2) {
    return [{ title: '工业专属成品', detail: '使用该等级蓝图选择工艺。可交易型号也能向其他玩家购买。' }];
  }
  const module = p.modules[key];
  const ship = p.ships[key];
  const book = p.skillBooks[key];

  if (key === 'qicheng') {
    hints.push({
      title: '初始配发与进站补领',
      detail: '创建角色时配发。驾驶逃生舱进站，本站没有其他已组装的自有舰船时立即免费补发，机库可直接换乘。',
      page: 'inventory',
    });
  }
  if (key === 'escape_pod') {
    hints.push({ title: '自动弹出', detail: '座舰被毁时自动乘坐逃生舱。停靠后可在机库换乘其他舰船。' });
  }
  if (
    ship?.npcOnly ||
    key === 'keeper_mender_hull' ||
    key === 'swarm_spore_hull' ||
    key === 'raider_boat' ||
    key === 'waylayer' ||
    key === 'blade_tooth'
  ) {
    hints.push({ title: '非玩家单位', detail: '这是 NPC 势力或海盗专用舰体，不面向舰长开放制造或直接驾驶。' });
  }
  if (key === 'implant_mingshi_starter') {
    hints.push({
      title: '新手专用植入体',
      detail: '新手绑定版本不在市场流通。可查看同系列的常规版本。',
      related: p.items.implant_mingshi_basic ? ['implant_mingshi_basic'] : [],
    });
  }
  if (key === 'raid_appearance') {
    hints.push({ title: '团队副本', detail: '通关高难度团队副本后可从奖励池获得。', page: 'raid' });
  }
  if (PAINT_VOUCHER_FACTION[key]) {
    const fk = PAINT_VOUCHER_FACTION[key];
    hints.push({
      title: `${FACTION_NAME[fk]} · 外观商店`,
      detail: '在外观窗口（万象港外观商店）使用通用币直接购买，也可在区域市场向其他玩家收购。',
      page: 'appearance',
    });
  }
  if (FACTION_SPECIAL_MATERIALS[key]) {
    const spec = FACTION_SPECIAL_MATERIALS[key];
    hints.push({
      title: `${FACTION_NAME[spec.faction]} · 势力特产材料`,
      detail: spec.desc,
    });
  }
  if (key === 'courier_crate') {
    hints.push({ title: '运输合同', detail: '承接运输合同时生成封装货箱，按合同要求送达。', page: 'contracts' });
  }

  for (const route of Object.values(ROOKIE_ROUTES)) {
    if (Object.hasOwn(route.rewards, key)) {
      hints.push({ title: '入门路线 · ' + route.name, detail: '完成该路线的目标后领取奖励。', page: 'learning' });
    }
  }
  for (const step of p.tutorial ?? []) {
    const award = step.items?.find((row) => row.typeKey === key);
    if (award) {
      hints.push({
        title: '新手航程 · ' + step.title,
        detail: `完成第 ${step.step} 步可获得 ${amount(award.quantity)} 件，发至克隆基地机库。每个角色限领一次。`,
        page: 'tutorial',
      });
    }
  }
  for (const offer of Object.values(p.factionShop)) {
    if (offer.typeKey !== key) continue;
    const side = offer.faction === 'all' ? '四大势力' : FACTION_NAME[offer.faction];
    const req = [`爵位 ${offer.minRank} 级`];
    if (offer.dept) req.push(`${AGENT_DEPT_NAME[offer.dept]}声望 ${offer.deptLevel} 级`);
    hints.push({
      title: side + ' · 势力商店',
      detail: `${req.join('、')}。兑换 ${offer.quantity} 件需 ${amount(offer.contribution)} 贡献${offer.coins ? '和 ' + amount(offer.coins) + ' 币' : ''}，实际折扣见商店。`,
      page: 'shop',
    });
  }
  if (module?.sect && module.faction) {
    const gov = p.strategyAi.governance;
    const group = gov.groups[module.faction]?.find((g) => 'political_' + g.key === key);
    if (group) {
      const reward = gov.rewards.module;
      hints.push({
        title: FACTION_NAME[module.faction] + ' · ' + group.name,
        detail: `爵位 2 级后在首都投靠该派系，声望达到 ${reward.reputation} 后，用 ${amount(reward.contribution)} 贡献在派系商店兑换。`,
        page: 'politics',
      });
    }
  }
  if (book && book.currency === 'coins' && book.sale !== 'factionShop') {
    const where =
      book.sale === 'coreAndWanxiang' ? '核心区或万象星域' : book.sale === 'factionShopOrWanxiang' ? '万象星域' : '任一空间站';
    hints.push({
      title: '技能窗口购书',
      detail: `停靠${where}，在「${p.skills[book.skill]?.name ?? name}」一行购买并注入，定价 ${amount(book.price)} 币。`,
      page: 'skills',
    });
  }
  if (product) {
    const hull = p.ships[product] ?? p.modules[product];
    if (product.startsWith('replica_') || p.fusion?.designs[product]) {
      hints.push({
        title: '玩家势力科研',
        detail: product.startsWith('replica_')
          ? '在玩家势力的仿制研发中查看前置条件，完成对应研究后由势力分配蓝图。'
          : '在玩家势力的融合研发中查看所需的组件与研究进度。',
        page: 'nation',
      });
    }
    if (hull?.faction && hull.rankRequired != null) {
      const rank = p.faction.rankNames[hull.faction]?.[hull.rankRequired] ?? `${hull.rankRequired} 级`;
      hints.push({
        title: '晋升发放 · 绑定蓝图',
        detail: `效忠${FACTION_NAME[hull.faction]}并晋升至「${rank}」，在机库查收专属蓝图。`,
        page: 'rank',
      });
    }
    if (hull?.upgradeOf && inventionTargets(p, hull.upgradeOf).includes(product)) {
      const prior = blueprintKeyOf(p, hull.upgradeOf);
      hints.push({
        title: '工业 · 发明',
        detail: `用「${title(hull.upgradeOf)}」蓝图拷贝和研究材料尝试发明，成功后获得限次蓝图拷贝。`,
        page: 'invention',
        related: prior && p.items[prior] ? [prior] : [],
      });
    }
    if (p.relic && Object.values(p.relic.categories).some((x) => x.products.includes(product))) {
      hints.push({
        title: '工业 · 遗物逆向',
        detail: '从遗迹站点取得遗物，鉴定后逆向研究，有机会得到限次蓝图拷贝。',
        page: 'relic',
      });
    }
  }
  if (it.category === 'mineral' || it.category === 'material') {
    const inputs = Object.values(p.items).filter((i) => i.refine?.outputs[key] && !p.resourceCatalog?.oreVariants[i.key]);
    if (inputs.length) {
      hints.push({
        title: '工业 · 精炼',
        detail: `将下列原料运到提供工业服务的站点精炼。每批 ${title(inputs[0].key)} × ${inputs[0].refine!.batch} 的基础产量为 ${amount(inputs[0].refine!.outputs[key])}。`,
        page: 'refine',
        related: inputs.map((i) => i.key),
      });
    }
  }
  const catalog = p.resourceCatalog;
  const ice = catalog?.ice.types[key],
    gas = catalog?.gas.types[key];
  if (ice || gas) {
    const space = (ice ?? gas)!.regions.map((v) => bands[v]).join('、');
    hints.push({
      title: ice ? '冰带采集' : '气云采集',
      detail: `在${space}寻找${ice ? '冰带，使用冰矿采集设备' : '气云，使用气体采集设备'}。上方可直接点击一键前往附近星系采集。`,
    });
  } else if (it.category === 'ore') {
    const rich = catalog?.oreVariants[key];
    const areas: Record<OreBand, string> = { high: '高安', low: '低安', nearWild: '近荒', deepWild: '深荒' };
    const zones = (Object.keys(ORE_MIX) as OreBand[])
      .filter((k) => ORE_MIX[k][key] > 0)
      .map((k) => areas[k])
      .join('、');
    hints.push({
      title: rich ? '富矿带采集' : '小行星带采矿',
      detail: rich
        ? '在低安、无安或裂隙的富矿带寻找这种矿石变体。上方可直接一键前往附近星系。'
        : `分布于${zones}。抵达小行星带后锁定对应矿石并启动采矿器，上方可直接一键前往采集。`,
      related: p.items.miner_std ? ['miner_std'] : [],
    });
  }
  const where = Object.entries(p.colony.planetResources)
    .filter(([, list]) => list.includes(key))
    .map(([kind]) => planets[kind] ?? kind);
  if (where.length) {
    hints.push({ title: '行星开采', detail: `在${where.join('、')}行星建立殖民地并采集「${name}」，上方可一键前往附近对应行星。`, page: 'colony' });
  }
  for (const r of p.colony.specialResources) {
    if (r.resource === key) {
      hints.push({
        title: '特殊行星资源',
        detail: `${FACTION_NAME[r.faction]} · ${r.planetTypes.map((t) => planets[t] ?? t).join('、')}行星，上方可一键前往附近星球建立殖民地。`,
        page: 'colony',
      });
    }
  }
  const sites = Object.values(p.explorationSites).filter((s) => s.containers?.loot.some((l) => l.typeKey === key));
  if (sites.length) {
    hints.push({
      title: '探索 · 站点容器',
      detail:
        '扫描并破解对应站点的容器，有机会获得。可探索 ' +
        [...new Set(sites.map((s) => s.names?.[0] ?? title(s.key)))].slice(0, 4).join('、') +
        '。',
      page: 'exploration',
    });
  }
  const raids = Object.values(p.raid?.templates ?? {}).filter((t) => t.loot.some((l) => l.item === key));
  if (raids.length) {
    hints.push({
      title: '团队副本掉落',
      detail: `通关团队副本「${raids.map((r) => r.name).join('、')}」有机会从最终宝箱获得。`,
      page: 'raid',
    });
  }
  const enemies = Object.values(p.npcs).filter(
    (n) => n.loot?.pool.some((l) => l.typeKey === key) || n.eliteLoot?.pool.some((l) => l.typeKey === key),
  );
  if (enemies.length) {
    hints.push({
      title: '战斗掉落',
      detail:
        '击败' + [...new Set(enemies.map((n) => title(n.key)))].slice(0, 4).join('、') + '等目标后，有机会在战利品中获得。',
      page: 'pve',
    });
  }
  const w = p.wreck;
  if (
    w.commonSalvage.some((s) => s.typeKey === key) ||
    Object.values(w.specialtySalvage).includes(key) ||
    Object.values(w.nativeSalvage).some((t) => t.pool.some((x) => x.typeKey === key))
  ) {
    hints.push({ title: '残骸打捞', detail: '在战斗地点寻找可打捞的残骸，用打捞设备回收。产物随残骸种类变化。', page: 'pve' });
  }
  if (Object.values(w.research.items).includes(key)) {
    hints.push({ title: '专属研究数据', detail: '通过打捞对应势力的专属舰残骸获取。', page: 'pve' });
  }
  if (p.relic && Object.values(p.relic.grades).some((g) => Object.values(g.identified).includes(key))) {
    hints.push({ title: '遗物鉴定', detail: '在工业窗口鉴定遗物，获得对应品类的鉴定结果。', page: 'relic' });
  }
  if (key.startsWith('mission_') && !it.tradable) {
    hints.push({ title: '任务专用', detail: '查看对应任务的发放条件和交付地点。', page: 'agents' });
  }
  if (p.worldEvent.prizes.some((prize) => prize.item === key)) {
    hints.push({ title: '世界事件奖励', detail: '在世界事件面板查看参与条件和奖励。', page: 'worldEvent' });
  }
  // 兜底覆盖所有常规/套装植入体（确保每一枚植入体都有清晰明确的探索/副本/市场获取渠道）
  if (it.category === 'implant' && !hints.length) {
    const imp = it.implant;
    if (imp?.set) {
      const setCn = IMPLANT_SET_NAME[imp.set] ?? imp.set;
      hints.push({
        title: `套装植入体 · ${setCn}系列`,
        detail: '产自高危裂隙首领、团队副本宝箱与深空稀缺探索站点，也可在区域市场或公开合同向其他玩家采购。',
        page: 'raid',
      });
    } else if (imp?.grade === 'superior') {
      hints.push({
        title: '高危探索与裂隙掉落',
        detail: '卓越品质植入体主要产自无主区/低安高级探索站点、裂隙精英战利品与团队副本，也可在区域市场直接选购。',
        page: 'exploration',
      });
    } else if (imp?.grade === 'refined') {
      hints.push({
        title: '探索站点与战斗掉落',
        detail: '精制品质植入体主要产自低安/无安探索站点容器、高阶异常空间与势力声望商店，也可在区域市场向玩家购买。',
        page: 'exploration',
      });
    } else {
      hints.push({
        title: '探索站点与市场流通',
        detail: '基础品质植入体可通过破解探索站点容器、清剿异常空间战利品或完成势力活动获得，也可在区域市场直接采购。',
        page: 'exploration',
      });
    }
  }
  if (!hints.length && module?.upgradeOf && !p.recipes[key] && p.items[module.upgradeOf]) {
    hints.push({
      title: '同系列基础型号',
      detail: '本型号没有直接制造配方。暂时没有卖单时，可查看基础型号的获取途径。',
      related: [module.upgradeOf],
    });
  }
  return hints;
}
