import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// 仅对高压缩比文本与 WASM 预生成 .gz（总共 <1 MB），GLB 模型由 Nginx 动态 gzip + 浏览器强缓存处理，兼顾最小镜像体积
const GZIP_EXT = /\.(js|css|json|svg|html|wasm)$/i;

/** 构建完成后为可压缩静态资源生成 9 级 .gz 文件，供 Nginx gzip_static 零 CPU 损耗直接下发。 */
function precompressGzip(): Plugin {
  let outDir = 'dist';
  return {
    name: 'xj-precompress-gzip',
    apply: 'build',
    configResolved(cfg) {
      outDir = cfg.build.outDir;
    },
    closeBundle() {
      const root = fileURLToPath(new URL('.', import.meta.url));
      const absOut = outDir.startsWith('/') || /^[a-zA-Z]:/.test(outDir) ? outDir : join(root, outDir);
      let count = 0;
      let rawBytes = 0;
      let gzBytes = 0;
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const full = join(dir, name);
          const st = statSync(full);
          if (st.isDirectory()) {
            walk(full);
            continue;
          }
          if (st.size < 1024 || !GZIP_EXT.test(name)) continue;
          const raw = readFileSync(full);
          const gz = gzipSync(raw, { level: 9 });
          // 只在压缩收益明显（至少省 8%）时写出 .gz，避免增加无用磁盘占用
          if (gz.byteLength < raw.byteLength * 0.92) {
            writeFileSync(full + '.gz', gz);
            count++;
            rawBytes += raw.byteLength;
            gzBytes += gz.byteLength;
          }
        }
      };
      walk(absOut);
      if (count > 0) {
        const mb = (n: number) => `${(n / 1048576).toFixed(2)} MB`;
        console.log(`[gzip] 预压缩 ${count} 个文件：${mb(rawBytes)} → ${mb(gzBytes)}（节省 ${Math.round((1 - gzBytes / rawBytes) * 100)}%）`);
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), precompressGzip()],
  build: {
    target: 'es2022',
    // 配置数据包和 three 单独成包长期缓存，不再告警
    chunkSizeWarningLimit: 2400,
    rollupOptions: {
      input: [fileURLToPath(new URL('./index.html', import.meta.url)), fileURLToPath(new URL('./gm/index.html', import.meta.url))],
      output: {
        // 大块第三方库、配置数据、星图数据各自成包：版本不变时浏览器永久缓存
        manualChunks(id) {
          if (id.includes('node_modules/three/')) return 'three';
          if (/node_modules\/(react|react-dom|scheduler|zustand)\//.test(id)) return 'react';
          if (id.includes('shared/generated/starMap')) return 'starmap';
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
