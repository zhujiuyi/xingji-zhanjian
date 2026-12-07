import { createRoot } from 'react-dom/client';
import { App } from './App';
import './ui/theme.css';
import { world } from './state/world';
import { useUi } from './state/store';
import { view } from './scene/GameView';
import * as act from './game/actions';

// 开发时挂到 window 上，方便在控制台检查状态
if (import.meta.env.DEV) Object.assign(window, { __xj: { world, useUi, view, act } });

createRoot(document.getElementById('root')!).render(<App />);
