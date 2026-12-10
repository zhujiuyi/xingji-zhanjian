# M8 本机演练

## 新角色首航 · 配置 `0f56eda3`

在独立空 PostgreSQL 库预置演练管理员，通过 GM 接口实际发码和激活。用生产网页的 Windows Chrome 注册、创建玄穹角色、推进起航教程、驾驶启程离站并使用 WebGPU。选中砺锋·一停靠，换新浏览器会话输入密码重新登录后核对原座舰和空间站，数据库教程进度为第 3 步。截图和日志在 `$env:TEMP\xj-m8-firstsmoke-20261210_115333`。

## 无主星球建国

从仓库根目录生成配置、导入素材并构建生产网页，参考下文的方式为演练准备独立空 PostgreSQL 库。脚本预置两名男爵军团长及其军团、已清除守卫的无主星球和停在设施位附近的运输舰。货舱有势力核心套件和 120 根燃料棒。

```powershell
$env:XJ_M8_NATION_EVIDENCE_DIR = Join-Path $env:TEMP 'xj-m8-unclaimed-founding'
node --import tsx tools/rehearsals/nationFounding.mjs
```

Chrome 实际预览建国、选择设施位、部署并加燃料。只用 GM 命令跳过 72 小时部署读条，随后核对核心运行、势力建立、星球控制权和套件扣除。第二名角色从网页申请加入，第一名角色批准，重新登录后核对附庸军团和角色效忠状态。

### 带地叛离、分封和星球易主

在独立 PostgreSQL 中另跑带地建国。Chrome 部署霆关·一核心，核心计时到期建立新势力并自动与玄穹开战。第二军团申请入盟，领袖批准并任命军务。网页发起收回霆关·二，调用正常到期结算快进 24 小时后重新分封给第二军团，星球控制者保持 `pf:1`。本机证据位于临时目录 `xj-m8-faction-rebellion-20261210_125202`。

复用该叛离战事，将领袖舰置于霆关·三表面 10 km，给一件占领装置，以 `siege.shieldDown` 准备已压制护盾，并通过 `insertFleet`、`insertSquadron` 准备 10 艘霹雳的支援舰队。Chrome 从星图部署占领装置，实际扣一件 `SIEGE`。重启后使用正常 `siege.tick` 按每步不超过 600 秒快进两小时。再重启和重登后，网页显示己方可关闭该星球护盾，数据库中控制者为 `pf:1`、占领进度为 100%、战争比分为 10 比 0，只有一条 `+10` 的易主事件。重登截图与对账位于临时目录 `xj-m8-occupation-settlement-20261210_130228`。

## 双人裂隙往返

在配置 `0f56eda3` 压力试航的独立空 PostgreSQL 中使用自然生成的艮-02「锈钟」浅层寂静裂隙 `RFT-610`。演练为两名角色准备技能、两艘经普通装配与登舰校验的罗盘，并将两舰布置在距入口约 1,000 km 处。两个 Chrome 会话分别创建或接受编队。队长用紧凑阵 0.5 AU 投放探针，定位紫色信号并共享。实库核对队员收到共享的同一入口，独立定位奖励仅给队长。

两人各自操作跃迁、进入内部星系 `2000000003` 并按原路返回。稳定度由 40 降到 36，对应四次通行；两艘原舰返回艮-02，保持同一编队。截图、运行日志和现场脚本位于本机临时目录 `xj-m8-group-rift-20261210_131023`。

### 天然三级遗物到指挥链路

沿用相同 PostgreSQL 世界，在另一条自然浅层裂隙 `RFT-703` 定位三级遗迹 RFS-104，网页操作回路开 4 箱，其中一箱产出残损遗物。原罗盘沿原路返回，再用自动驾驶飞 6 跳，实耗 138.03 秒并停靠 Λ-41.3 诺摩斯空间站。入站后通过网页把遗物拖入机库，鉴定实际扣 15,000 币，发放指挥类残损遗物。真实逆向消耗 3 份研究数据及 1 个稳健推演芯片，交付两次可用的远古科技型机动协同指挥链路蓝图副本。

网页实际开一批，扣设施费 89,770 币，实耗 26 份天然织星者合金和 55 份天然遗迹零件，其余必要材料用有记录的夹具补足。交付一件模块时，原副本回机库，剩可制造 1 次。用 GM 准备鉴定和制造资金、技能、研究用品及材料差额，以正常到期处理推进等待。核对航行、鉴定、逆向、制造和资产流水，记录位于本机临时目录 `xj-m8-relic-research-20261210_133518`。

制造页现按服务端同一公式显示副本余量。换新版生产网页重新登录，副本 `7356` 的批数上限为 1，输入 3 后恢复到 1，预览仅制造一件。实际模块 `7365` 和副本均仍在机库，复验未增加订单或改动资产。截图及日志沿用上述证据目录内的 `copy-limit-retest.log`。

## 无安座舰对抗

从仓库根目录生成配置和生产网页，再用全新 PostgreSQL 库启动演练。脚本会创建两个试航角色，预置教程毕业、装配所需技能及机库里的船体和装备。装配和登舰走服务器正常校验。双方随后从无安星系孤崖相距 5 公里处开始，使用正常的锁定、伤害、舰损和逃生舱规则。

```powershell
npm run build:config
npm run build -w client

# 首次准备专用 PostgreSQL 容器。已有这个演练容器时，直接新建本轮的空库。
$dockerExe = 'E:/DockerDesktop/App/resources/bin/docker.exe'
$duelContainer = 'xingji-m8-pvp-pg'
& $dockerExe run --detach --name $duelContainer --env POSTGRES_HOST_AUTH_METHOD=trust --env POSTGRES_USER=xj --env POSTGRES_DB=xj --publish 127.0.0.1::5432 postgres:16-bookworm
& $dockerExe exec $duelContainer pg_isready -h 127.0.0.1 -U xj -d xj

$duelAddress = & $dockerExe port $duelContainer 5432
$duelDatabase = 'pvp_' + (Get-Date -AsUTC -Format 'yyyyMMdd_HHmmss')
& $dockerExe exec $duelContainer createdb -U xj $duelDatabase
$env:DATABASE_URL = "postgres://xj@$duelAddress/$duelDatabase"
```

自动验证通过两个独立的 Chrome 浏览器上下文登录。脚本使用页面总览和武器按钮发起对抗，核对互相受到伤害、残骸、逃生舱和重登。Playwright 可像 `firstFlight.mjs` 一样通过 `XJ_M8_PLAYWRIGHT_MODULE` 指定 ESM 入口。

```powershell
$env:XJ_M8_PVP_EVIDENCE_DIR = Join-Path $env:TEMP $duelDatabase
node --import tsx tools/rehearsals/pilotDuel.mjs
```

真人轮次在另一个空库运行。两位操作者分别在两个隔离浏览器会话里打开脚本显示的本机地址，使用各自的临时密码登录。脚本保持服务运行并记录实际舰损，操作者完成重登复核后在演练终端按 Enter 收尾。

```powershell
$env:XJ_M8_PVP_PASSWORD_A = Read-Host -MaskInput 'A 的临时试航密码，至少 10 位'
$env:XJ_M8_PVP_PASSWORD_B = Read-Host -MaskInput 'B 的临时试航密码，至少 10 位'
node --import tsx tools/rehearsals/pilotDuel.mjs --manual
Remove-Item Env:XJ_M8_PVP_PASSWORD_A, Env:XJ_M8_PVP_PASSWORD_B
```

双方从「总览 → 战斗」选中对方，Ctrl 加点击锁定，再用座舰武器按钮开火。真人验收记录装配、实际操作者、起始相对距离、换边、胜负或退出、战斗时长，并在战斗记录和重登时核对两边看到的结果。默认双方都是标准梭镖。可用 `XJ_M8_PVP_FIT_A` 和 `XJ_M8_PVP_FIT_B` 选择已核验可驾驶的配置装配，然后重新建空库交换装配。日志里的造价按舰体及装上的装备基准价计算，覆盖默认无额外物资夹具。不同实测需要按 M8 计划补齐投入、条件及驾驶记录。

### 本机实跑 · 2026-12-10

同一自动化操作者分别控制两个隔离的 Windows Chrome 上下文。两轮都使用新 PostgreSQL 库和配置 `a4663d50`。双方各用 60,369 币的标准梭镖，在无安星系孤崖相距 5 公里，通过网页锁定、开火并看到对方掉血。

- 第一轮于 11:01:06 UTC 确认互伤，约 83 秒后 A 击毁 B。生成 1 份残骸，重新加载页面后 A 保留梭镖、B 保留逃生舱。截图目录为 `$env:TEMP\xj-m8-pilot-duel-079d512`。
- 第二轮于 11:09:24 UTC 确认互伤，约 87 秒后 B 击毁 A。生成 1 份残骸，双方用新浏览器会话重新登录，确认 A 为逃生舱、B 保留梭镖。截图目录为 `$env:TEMP\xj-m8-duel_20261210_110906`。
- 真人夹具已验证两账号可登录同一演练入口。独立操作者的对抗样本和 M8 真人胜率验收待采集。

### 澄心与镇岳交火 · 配置 `28886be8`

澄心 `fit_chengxin_std` 共 2,017,640 币，镇岳 `fit_zhenyue_std` 共 2,083,697 币，造价差相对均价为 3.22%。两舰武器的基础最佳射程分别为 8 和 28.8 公里，5 公里起步用于验证交火。两人夹具均设置 `cruiser_piloting`、`medium_weapons`、`gunnery` 和 `rigging` 为 1 级，`phase_theory` 和 `heavy_gun_hull` 为 3 级。服务端用玩家平时的接口逐件安装装备并登舰。

可将同配置的客户端构建到独立目录，以下命令通过新空库和两个 Chrome 上下文验证交火。真人演练保留相同的装配变量，按上面的 `--manual` 方式另开一轮。

```powershell
$env:XJ_M8_CLIENT_DIST = Join-Path $env:TEMP 'xj-m8-cruiser-web'
npm run build -w client -- --outDir $env:XJ_M8_CLIENT_DIST
$env:XJ_M8_PVP_FIT_A = 'fit_chengxin_std'
$env:XJ_M8_PVP_FIT_B = 'fit_zhenyue_std'
node --import tsx tools/rehearsals/pilotDuel.mjs --exchange-only
```

2026-12-10 11:20:47 UTC，两套客户端在相同版本的服务端登录后均从总览锁定并击伤对方，脚本通过。截图目录为 `$env:TEMP\xj-m8-cruisers_20261210_112026`。

### 澄心与镇岳舰损和重登 · 配置 `0f56eda3`

2026-12-10 用同配置的独立生产网页和新 PostgreSQL 库完成一场无头 Chrome 自动对抗。沿用上述装配、造价、技能前置和 5 公里起步条件。11:34:32.567 UTC 确认互伤，约 91.15 秒后镇岳击毁澄心。数据库记录一份澄心残骸。双方分别换全新的浏览器会话登录，澄心驾驶员仍为逃生舱，镇岳驾驶员仍在原舰。截图和运行日志在 `$env:TEMP\xj-m8-cruiser-loss-20261210_113402`。真人对抗仍待独立操作者参与。

[M8 战斗目标和六条旅程](../../docs/开发计划/M8-正式上线与可玩性验收.md)

## 招募到舰队群协同行军

按上面的方式新建空库。夹具只预置新角色、教程毕业、5 级爵位所需贡献和 100 万游戏币，舰队、指挥官、舰队群和行军指令均由 Chrome 操作正式网页创建。脚本从砺锋·一船坞招募两支舰队和一位指挥官，核对首日租金及日薪后，在战略地图安排两队一同抵达赤台，换新浏览器会话登录并核对舰队群、实际到达和数据库记录。

```powershell
$env:XJ_M8_FLEET_EVIDENCE_DIR = Join-Path $env:TEMP $duelDatabase
node --import tsx tools/rehearsals/fleetJourney.mjs
```

### 本机实跑 · 2026-12-10

用独立空 PostgreSQL 和 Windows Chrome 的生产网页 `a4663d50`。角色从砺锋·一通过船坞分别雇佣两支梭镖舰队，再招募指挥官赫连定川并派到第 2 舰队。三笔 S10 各扣 20,000、20,000 和 2,000 币，余额从 1,000,000 变为 958,000。

网页保存「并星协同行军」，战略图选入两队并实际点选赤台，数据库记录的共同到达时间为 11:12:47.228 UTC。用新的浏览器会话重新登录，两队仍在舰队群中。11:12:49.990 UTC 已在网页和数据库核对两队均到达并驻守，指令队列清空。截图目录为 `$env:TEMP\xj-m8-fleet_20261210_111008`。旅程 5 的领地经营、托管委托和战斗交接采用计划中的后续场景。

## 军团公共仓库移交 · 配置 `0f56eda3`

在独立空 PostgreSQL 库预置两名教程已毕业的角色。团长具备勋士资格，有 1,000,000 币及个人机库里的 500 赭石矿。用 Chrome 从军团窗口创建长桥试航军团，扣除 500,000 币，并在砺锋·一生成办公室。团长把 500 赭石矿存入公共分区并邀请另一角色。另一角色在新浏览器会话接受邀请，经团长授予「成员」职位后重新登录，取出全部 500 赭石矿。

两边在网页和数据库中核对公共分区的 `+500`、`−500` 日志与接收人的个人机库数量。截图和运行日志在 `$env:TEMP\xj-m8-orgsmoke-20261210_115542`。运行出现一条 PostgreSQL 驱动的同连接并行查询弃用提示，存取及账目核对通过。

## 建国、战争和星球易主的定向复验

2026-12-10 在 PGlite 和加速时钟上重跑四个文件里的五项已有验收，全部通过。

| 用例 | 对账结果 |
| --- | --- |
| 建国 | 新势力有两颗星球，附庸任军务、取得新分封和 10 点配额，审计通过。 |
| 玩家进攻与易主 | 玩家势力宣战，护盾下线后启用占领装置。易主后星图控制者改变，攻击方得到对应战争分，审计通过。 |
| 叛离建国 | 两块封地带入新势力并保留原军团持有者。原籍爵位冻结且被剥夺，玩家势力立即进入免准备费的战争。 |
| 讨伐到和谈 | 玩家对 NPC 势力宣战并扣 1,000 万准备费，NPC 派出讨伐并发紧急战事通知。厌战度达到阈值后执行停战。 |
| 条约割让 | 只割让约定的那颗星球，控制变化和战争结束事件各一条。重启后重试仍保持一次结算，战争分保持 20，十天停战期间到点恢复中立，审计通过。 |

该轮使用夹具准备势力、战争状态与读条。正式网页和真实 PostgreSQL 上的连贯旅程、NPC 主动发起的完整场景及战后补员和恢复仍需实跑。[建国与易主](../../server/test/m6aAcceptance.test.ts) · [讨伐到和谈](../../server/test/m6Acceptance.test.ts) · [叛离建国](../../server/test/nation.test.ts) · [条约割让](../../server/test/war.test.ts)

## 四服务持续运行

从已就绪的本机四服务入口开始观测。脚本默认每分钟采样一次，持续 24 小时，保存就绪状态、模拟步时长、失败步数、内存和在线人数。短演练可以指定后两个参数缩短时长和采样间隔，单位为秒。

```powershell
$wallLog = Join-Path $env:TEMP ('xj-m8-wall-' + (Get-Date -AsUTC -Format 'yyyyMMdd-HHmmss') + '.jsonl')
node tools/rehearsals/watchStack.mjs http://127.0.0.1:18082/status | Tee-Object -FilePath $wallLog
```

观测前后记录实际镜像、容器启动时间和重启次数。跨过 05:00 UTC 后检查游戏日志和 `server_state.last_daily_day` 是否已推进，通过备份服务的 `sh /usr/local/bin/xj-backup --check` 验证当日归档。结束记录应有 `end` 汇总，核对日志内的采样空档、失联、慢步和错误。重启、独立恢复和资产复核沿用部署说明，记录各自的时间点和镜像。正式目标机使用最终候选重新采样。

### 既有试航构建观测 · 2026-12-10

`079d512` 记录的回环栈为 `xingji-m8-release`，端口 `18082`，配置包 `a4663d50`、星图 `e67dbf7d`、数据库迁移 0115。容器镜像摘要前缀为游戏 `7e71a19d1c21`、网页 `fbc45fe5d011`。两容器分别于 10:41:49、10:47:10 UTC 启动。11:13 UTC 核对四服务均健康，重启次数均为 0。数据库的开局时间为 `1796898370453`，日结序号 `20797`。当日归档 `xj-20261210.dump` 大小 1,163,547 字节，`pg_restore --list` 校验通过。

墙钟观测于 10:57:02 UTC 启动，日志在 `$env:TEMP\xj-m8-wall-20261210-105701\status.jsonl`。截至 11:13:02 UTC 的 17 次采样均就绪，模拟错误为 0，完整模拟步峰值为 13.12 毫秒，内存峰值 213 MB。连续 24 小时、跨日及正式候选构建的观测结果待补签。

### 独立候选构建 · 2026-12-10

`xingji-m8-candidate` 使用回环端口 `18084` 和自己的 `pgdata`、`pgbackups` 卷。经过一次完整冷启动和最后一次仅重建游戏容器，四个服务均健康。配置为 `0f56eda3`，完整配置哈希 `b4f9b76365d09800e63cc3d136572601cfe1c96b89fa8a58b081446fc998d26b`，星图 `e67dbf7d`。最终游戏镜像摘要为 `abd036c03b25c9d2141ba4a0e4a12c08b3ac3141d86a3ecef59957977544c05a`，网页镜像为 `7f665e19b3e3f0235ff80f28f38024eeb5083c3f201070b8c29ac3dd97ef9566`。容器中数字腐蚀、交战、结算、战斗服务和数值模拟入口共五个文件的 SHA-256 均与构建时冻结的源码一致。

空库生成 277 个星系、37 个星域、1,450 颗星球、44 支 NPC 舰队和 80 名指挥官。迁移为 0115，账号、角色、邀请码均为 0。最终游戏容器于 11:48:14 UTC 启动，保持原开局时钟 11:43:41.977 UTC。实际 Chrome 渲染了玩家和运维后台的登录页。日结序号 `20797`，当日 `xj-20261210.dump` 归档大小 1,161,808 字节、校验通过。

11:49:29.792 UTC 开始候选 24 小时监测，首样本就绪，模拟错误数为 0，完整模拟步峰值 9.05 毫秒。日志为 `$env:TEMP\xj-m8-candidate-18084-0f56eda3\final-status.jsonl`，首行记录两个运行镜像的完整摘要。该目录的 `status.jsonl`、`preview-end.json` 和本地 `xingji-m8-candidate-game:preview-0f56eda3` 镜像保存重建前的预演证据。连续观测到期及跨日核对仍待签收。

[日结、监控、备份与恢复](../../docs/部署说明.md#6-备份与恢复)
