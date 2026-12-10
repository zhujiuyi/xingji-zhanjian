import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  build: {
    // 配置数据包（约 2.3 MB，gzip 约 360 kB）和 three（约 650 kB）是已知的大块，单独成包长期缓存，不再告警
    chunkSizeWarningLimit: 2400,
    rollupOptions: {
      input: [fileURLToPath(new URL('./index.html', import.meta.url)), fileURLToPath(new URL('./gm/index.html', import.meta.url))],
      output: {
        // 大块第三方库和配置数据单独成包：版本不变时浏览器可长期缓存
        manualChunks(id) {
          if (id.includes('node_modules/three/')) return 'three';
          if (/node_modules\/(react|react-dom|scheduler|zustand)\//.test(id)) return 'react';
          if (id.includes('shared/generated/')) return 'configpack';
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      // 保持浏览器原来的 Host，GM 后台 POST 的同源检查（Origin 与 Host 一致）才能通过
      '/api': { target: 'http://localhost:3001', changeOrigin: false },
      '/status': 'http://localhost:3001',
      '/ws': { target: 'ws://localhost:3001', ws: true },
    },
  },
});
