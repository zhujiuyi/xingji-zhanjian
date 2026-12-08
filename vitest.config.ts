import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['{shared,server,client,tools}/{src,test}/**/*.test.{ts,tsx}'],
    environment: 'node',
    testTimeout: 60000,
    // M4 配置变大后开服（NPC 商人首次挂单）变慢，全量并行跑时 beforeAll 会超过默认的 10 s
    hookTimeout: 60000,
  },
});
