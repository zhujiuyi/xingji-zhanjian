import type { GameServer } from '../game';

export interface GalaxyNewsItem {
  id: string;
  category: 'battle' | 'war' | 'economy' | 'universe';
  categoryLabel: string;
  title: string;
  summary: string;
  at: number;
  systemId?: number;
  systemName?: string;
}

/**
 * M9c-3 银河新闻简报（星海日报）：
 * 聚合近期全服重大战报、活跃战局与宇宙实时概览，给单人/小圈子服营造鲜活演进的星际氛围。
 */
export async function buildGalaxyNews(game: GameServer): Promise<{ items: GalaxyNewsItem[]; generatedAt: number }> {
  const now = Date.now();
  const items: GalaxyNewsItem[] = [];

  // 1. 近期战报头条（取最近 12 条，筛选具代表性的高舰数/击毁战报）
  try {
    const rows = await game.db.query<{ id: number; payload: unknown; created_at: number }>(
      `select id, payload, created_at from battle_report order by created_at desc limit 12`,
    );
    for (const r of rows) {
      const p = (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as {
        systemId?: number;
        systemName?: string;
        winner?: string;
        sides?: { name?: string; initialShips?: number; lostShips?: number; lossValue?: number }[];
      } | null;
      if (!p) continue;
      const sysId = p.systemId;
      const sysName = p.systemName ?? (sysId != null ? game.map.systems[sysId]?.name : undefined) ?? '未知星系';
      const totalShips = (p.sides ?? []).reduce((s, x) => s + (x.initialShips ?? 0), 0);
      const totalLost = (p.sides ?? []).reduce((s, x) => s + (x.lostShips ?? 0), 0);
      const totalValue = (p.sides ?? []).reduce((s, x) => s + (x.lossValue ?? 0), 0);
      const sideNames = (p.sides ?? []).map((x) => x.name).filter(Boolean).join(' vs ');
      items.push({
        id: `battle-${r.id}`,
        category: 'battle',
        categoryLabel: totalShips >= 20 ? '大规模会战' : '星域战报',
        title: `${sysName} 爆发舰队交火${sideNames ? `（${sideNames}）` : ''}`,
        summary: `参战约 ${totalShips || '若干'} 艘舰船，共击毁 ${totalLost} 艘${totalValue > 0 ? `，累计战损 ${Math.round(totalValue).toLocaleString('zh-CN')} 币` : ''}。`,
        at: Number(r.created_at) || now,
        systemId: sysId,
        systemName: sysName,
      });
      if (items.length >= 6) break;
    }
  } catch {
    // 战报表为空或尚未初始化时优雅降级
  }

  // 2. 活跃星际战争快讯
  try {
    const wars = await game.db.query<{ id: number; a: string; b: string; started_at: number }>(
      `select id, a, b, started_at from war_state where status = 'active' order by started_at desc limit 4`,
    );
    for (const w of wars) {
      items.push({
        id: `war-${w.id}`,
        category: 'war',
        categoryLabel: '星际战局',
        title: `势力战火持续：${w.a} 与 ${w.b} 处于交战状态`,
        summary: '双方边境星系已进入高度戒备，商队与采矿舰队途经前线星域请留意星图战火前线图层。',
        at: Number(w.started_at) || now,
      });
    }
  } catch {
    // 兼容无活跃战争或表名差异
  }

  // 3. 万象商讯与宇宙态势播报（保证任何新服也有可读的沉浸简报）
  const sysTotal = Object.keys(game.map.systems).length;
  const regTotal = Object.keys(game.map.regions).length;
  items.push({
    id: `econ-hub-${Math.floor(now / 3600_000)}`,
    category: 'economy',
    categoryLabel: '万象商讯',
    title: '全星域星际贸易网络运转正常',
    summary: `当前银河涵盖 ${regTotal} 大星域、${sysTotal} 个星系。可在「市场 → 商路雷达」实时扫描高安与低安跨站价差套利机会。`,
    at: now - 60_000,
  });

  if (items.length < 3) {
    items.push({
      id: 'universe-frontier',
      category: 'universe',
      categoryLabel: '开拓公告',
      title: '外圈近荒与深荒星域等待舰长探索',
      summary: '在星图顶栏开启「探索迷雾」即可追踪星海开拓进度；外圈富矿带、冰带、气云与远古遗迹蕴藏高阶蓝图与稀有植入体。',
      at: now - 120_000,
    });
  }

  items.sort((a, b) => b.at - a.at);
  return { items: items.slice(0, 10), generatedAt: now };
}
