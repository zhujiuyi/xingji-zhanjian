# 星际战舰（暂名）

类 EVE 操作方式的原创多人在线 3D 太空沙盒网页游戏。设计文档在 `docs/`，开发进度见 `开发进度.md`。

## 目录

| 目录 | 内容 |
|---|---|
| `shared/` | 配置类型、计算公式、网络协议（客户端和服务器共用） |
| `server/` | 游戏服务器（Node.js） |
| `client/` | 浏览器客户端（Vite + React + Three.js） |
| `tools/` | 配置构建、素材导入等工具 |
| `config/` | YAML 配置表 |
| `素材/` | 美术成品 |

## 常用命令

```powershell
npm install
npm run build:config
npm run import:assets
npm run dev
```

开发时浏览器打开 http://localhost:5173 。
