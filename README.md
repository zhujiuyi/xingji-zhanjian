# 星际战舰（暂名）

类 EVE 操作方式的原创多人在线 3D 太空沙盒网页游戏。设计文档在 `docs/`，开发进度见 `开发进度.md`。

## 目录

接手开发先看[开发进度](开发进度.md)。放行状态见 [M8 上线清单](docs/开发计划/M8-正式上线与可玩性验收.md)，剩余工作、已拍板决定与处理方案见[后续工作计划](docs/开发计划/后续工作计划.md)，各领域验收结论见[总清单](docs/审计/总清单.md)，规格之外的实现口径见[工程决定与拍板记录](docs/工程决定与拍板记录.md)。本机运行、PostgreSQL、Docker Compose、备份恢复与玩家工具 API 见[部署说明](docs/部署说明.md)。

| 目录 | 内容 |
|---|---|
| `shared/` | 配置类型、计算公式、网络协议（客户端和服务器共用） |
| `server/` | 游戏服务器（Node.js） |
| `client/` | 浏览器客户端（Vite + React + Three.js） |
| `tools/` | 配置构建、素材导入等工具 |
| `config/` | YAML 配置表 |
| `素材/` | 美术成品 |

## 常用命令

首次检出需要 Git LFS 下载贴图、立绘和静态图标。配置包和星图由仓库内的 YAML 与星图源文件生成。素材导入会从代码生成全部模型、两级低模和对应图标，见[技术方案](docs/技术方案.md#第四阶段--舰船与建筑曲面模型)。

```powershell
git lfs pull
npm ci
npm run build:config
npm run import:assets
npm run dev
```

开发时浏览器打开 http://localhost:5173 。

## License / 许可证

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE) 适用于 zhujiuyi 拥有版权且有权授权的内容；第三方内容仍遵循各自原有许可，已授予的旧版本许可不受影响。
