import { build } from 'esbuild';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 生产服务端预打包脚本：
 * 把 server/src/main.ts 与 server/src/tools/gm.ts 编译为原生 Node ESM 单文件，
 * 生产镜像无需安装 tsx / typescript / sharp / three / pglite 等 200+ MB 开发依赖，
 * 冷启动直接走 V8 原生执行，启动更快、内存更低、镜像体积缩减 ~80%。
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = join(root, 'server/dist');
mkdirSync(outDir, { recursive: true });

/** 生产打包时剥离仅用于本地开发的 pglite，避免 esbuild 把 @electric-sql/pglite 提升为顶层静态 import。 */
const stripPglitePlugin = {
  name: 'strip-pglite',
  setup(b) {
    b.onResolve({ filter: /\/pglite(?:\.ts)?$/ }, (args) => {
      if (args.importer.replace(/\\/g, '/').endsWith('/server/src/db/db.ts')) {
        return { path: 'xj-pglite-stub', namespace: 'xj-stub' };
      }
      return undefined;
    });
    b.onLoad({ filter: /.*/, namespace: 'xj-stub' }, () => ({
      contents: `export async function openPglite(){ throw new Error('生产精简镜像未打包 PGlite，请设置 DATABASE_URL 连接 PostgreSQL'); }`,
      loader: 'js',
    }));
  },
};

const common = {
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: 'none',
  // 生产镜像仅保留这 3 个极小运行时原生/WASM 依赖
  external: ['pg', 'pg-native', 'ws', 'hash-wasm'],
  plugins: [stripPglitePlugin],
  banner: {
    js: `import { createRequire as __xjCreateRequire } from 'node:module'; const require = __xjCreateRequire(import.meta.url);`,
  },
};

const t0 = Date.now();
await Promise.all([
  build({ ...common, entryPoints: [join(root, 'server/src/main.ts')], outfile: join(outDir, 'main.mjs') }),
  build({ ...common, entryPoints: [join(root, 'server/src/tools/gm.ts')], outfile: join(outDir, 'gm.mjs') }),
]);

const kb = (f) => `${(statSync(join(outDir, f)).size / 1024).toFixed(0)} KB`;
console.log(`服务端预打包完成（${Date.now() - t0} ms）：dist/main.mjs (${kb('main.mjs')})，dist/gm.mjs (${kb('gm.mjs')})`);
