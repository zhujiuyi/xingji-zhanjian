import { Component, Suspense, type ReactNode } from 'react';

/**
 * 按需加载的窗口外壳：每个窗口各自一层 Suspense（首次打开一个窗口时，别的窗口不会一起消失），
 * 外面再包一层错误边界——服务器更新版本后旧分包会 404，这时自动刷新一次页面拿新版本，而不是整个界面白屏。
 */
const RELOAD_KEY = 'xj-chunk-reload-at';

/** 分包加载失败时刷新页面（30 秒内最多一次，避免死循环）。返回是否已触发刷新。 */
export function reloadForNewVersion(): boolean {
  const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
  if (Date.now() - last < 30_000) return false;
  sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  location.reload();
  return true;
}

class ChunkBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(): void {
    reloadForNewVersion();
  }
  render(): ReactNode {
    if (this.state.failed) return <div className="toast">游戏版本已更新，请刷新页面（F5）</div>;
    return this.props.children;
  }
}

export function LazyWindow(props: { show: boolean | undefined; children: ReactNode }) {
  if (!props.show) return null;
  return (
    <ChunkBoundary>
      <Suspense fallback={null}>{props.children}</Suspense>
    </ChunkBoundary>
  );
}
