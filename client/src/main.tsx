import { createRoot } from 'react-dom/client';
import { App } from './App';
import './ui/theme.css';
import { world } from './state/world';
import { useUi } from './state/store';
import { view } from './scene/GameView';
import * as act from './game/actions';
import { reloadForNewVersion } from './ui/LazyWindow';

// 服务器更新版本后，旧页面预加载分包失败：刷新一次拿新版本
window.addEventListener('vite:preloadError', (e) => {
  if (reloadForNewVersion()) e.preventDefault();
});

// 开发时挂到 window 上，方便在控制台检查状态
if (import.meta.env.DEV) Object.assign(window, { __xj: { world, useUi, view, act } });

createRoot(document.getElementById('root')!).render(<App />);
