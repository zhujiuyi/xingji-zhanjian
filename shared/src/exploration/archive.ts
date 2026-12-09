export interface ArchiveView {
  pages: number[];
  title: string | null;
  firstDiscoverer: string | null;
  appearances: number;
  chartIntel: number;
}

/** 《世界观设定》中的已知历史。收集者每解读一份碎片便恢复下一页。 */
export const WEAVER_RECORD = {
  key: 'broken_network',
  name: '断裂的星门网',
  title: '织网见证者',
  pages: [
    '航道图上，星系不是被航线相连，而是被一座座星门缀入同一张网。',
    '最古老的门框上留着相同的细纹。今天的人把它们的建造者叫作织星者。',
    '崩塌之后，墓地与废弃工厂仍在运作。靠近它们的船会惊动守墓者。',
    '并非所有机械都成了遗迹的守卫。诺摩斯保存着另一条机械文明的历史。',
    '边缘星域的荒巢脱离了奥瑟里亚母巢。它们在那里筑巢、孵化，向邻星扩散。',
    '复原的航线在万象港交汇。四大势力在这片中立地带交易，启程时却各自驶向不同的边界。',
  ],
} as const;
