import { FACTION_NAME } from '@xj/shared/config/types';
import { AXE_NAMES, COURIER_NAMES } from '@xj/shared/tech/spec';

// 模型登记表同时用于配置校验和素材导入。只登记明确支持的名称，避免把拼写错误当成新船。
const factions = Object.values(FACTION_NAME);
const common = new Set(
  `梭镖 斧钺 长戟 启程 掘蚁 深犁 驮兽 拾雾 拾荒 岩犀 凿冰 冰犀 夜渡 铁驮 巨舶 远渡 矿城 逃生舱
钩索 迷针 暗烛 罗盘 罗网 号角 回春 蔽日 锁链 无影 冲车 巨弩 帅旗 砥柱 楼船 霹雳 巨鲲 开天`.split(/\s+/),
);
const hulls = new Set(
  `劫掠艇 截道者 刃齿 NS-01 NS-02 NS-03 NS-05 NS-07 NS-10 NS-20 NA-01 NA-02 NA-03 NA-05 NA-07 NA-10 NA-20 NS-07X NA-U1 NA-U2
芙蕾 珂洛 黛薇娜 琳恩塔 葳拉希 索尔莫 雅丝蒂娜 妮拉 蒂希 茜莉亚 瑞洛恩 珂莫娜 黛希亚 芙缇娅 索薇娜
戍卒 破阵 镇岳 霆钧 玄甲 镇国 擎天 斥垒 营门 坚壁 烽台 金汤 行营 帝阙 固本
微光 流萤 照壁 晨辉 曜日 天光 永昼 霁影 掠虹 澄心 逐光 镜湖 霁月 皓空 慈光
修补者 孢虫 夺货者 毒舌 屠夫 铁砧 红喙 锚头 余烬执事 哨卫 守门人 刻铭者 巨柱 铸造监工 遗迹守护者 苏醒巨像 噬骨者 甲背兽 吐酸者 巢卫 巢母 裂颚`.split(
    /\s+/,
  ),
);
for (const name of [...common,...AXE_NAMES,...COURIER_NAMES]) for (const faction of factions) hulls.add(name + '_' + faction);

// 场景最长边，单位米。保留已发布母模的精度，使更换尺寸来源时挂点、压缩网格与缓存键不变。
const single = {
  据点炮台: 120,
  织纹炮台: 150,
  苏醒信标: 300,
  荒巢巢穴_1级: 200,
  荒巢巢穴_2级: 320,
  荒巢巢穴_3级: 512,
  荒巢巢穴_4级: 819.2000122070312,
  荒巢巢穴_5级: 1310.699951171875,
  荒潮之心: 5000,
  信号点信标: 12,
  星门: 2000,
  星门_激活中: 2000,
  玄穹空间站: 6000,
  曜光空间站: 5000,
  诺摩斯空间站: 5000,
  奥瑟里亚空间站: 5000,
  万象港中枢站: 40000,
  万象外关站: 4000,
  独立空间站: 2000,
  无旗者据点: 3000,
  中枢残骸: 10000,
  环星巨城残段: 50000,
  营垒部署件_前线船坞: 800,
  营垒部署件_点防御塔: 40,
  营垒部署件_相位锚定塔: 50,
  营垒部署件_维修平台: 50,
  营垒部署件_轻型炮台: 30,
  营垒部署件_重型炮台: 60,
  小行星_圆: 80,
  小行星_尖: 220,
  小行星_长: 140,
  冰山_蓝冰: 100,
  冰山_白霜冰: 100,
  冰山_暗冰: 100,
  冰山_星髓冰: 100,
  遗迹容器: 20,
  数据容器: 20.29,
  密封货箱: 8,
  货柜: 10,
  舰船残骸_小: 50,
  舰船残骸_中: 250,
  舰船残骸_大: 800,
  舰船残骸_旗舰: 2000,
};
const buildings = {
  小型空间站: 1500,
  中型空间站: 3000,
  大型空间站: 6000,
  采矿设施: 600,
  监听站: 535.9152221679688,
  重型炮台: 300,
  防空炮台: 200,
  势力核心: 4000,
  超级船坞: 12000,
  跳跃桥: 1000,
  信标塔: 400,
  行星护盾发生器: 800,
  占领装置: 228.29971313476562,
  边境据点: 1500,
};
const auxiliaries = {
  无人机_中型: 5,
  无人机_后勤: 5,
  无人机_电子战: 5,
  无人机_轻型: 5,
  无人机_重型: 5,
  无人机_驻停: 5,
  舰载机: 28.02300453186035,
  导弹: 3,
};
export const sceneLengths = new Map<string, number>(Object.entries(single));
const buildingIcons = new Set<string>();
const moduleIcons = new Set<string>(Object.keys(single).filter((name) => name.startsWith('营垒部署件_')));
for (const [base, length] of Object.entries({ ...buildings, ...auxiliaries })) {
  for (const faction of factions) {
    const name = base + '_' + faction;
    sceneLengths.set(name, length);
    if (base in buildings && base !== '边境据点') buildingIcons.add(name);
    if (base in auxiliaries && base !== '导弹') moduleIcons.add(name);
  }
}
export function generatedModel(dir: string, name: string) {
  return dir === '舰船' ? hulls.has(name) : dir === '场景物体' && sceneLengths.has(name);
}
export function generatedIcon(dir: string, name: string) {
  return dir === '舰船'
    ? hulls.has(name)
    : dir === '建筑'
      ? buildingIcons.has(name)
      : dir === '装备' && moduleIcons.has(name);
}
