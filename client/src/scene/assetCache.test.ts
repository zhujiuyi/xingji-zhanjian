import { afterEach, describe, expect, it, vi } from 'vitest';
import { cacheStats, fetchCached, manifestVersion, recordValid } from './assetCache';

describe('资源本地缓存', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('清单内容不变时版本不变，内容一变版本就变', () => {
    const a = manifestVersion('{"models":{"a":"models/a.glb"}}');
    expect(manifestVersion('{"models":{"a":"models/a.glb"}}')).toBe(a);
    expect(manifestVersion('{"models":{"a":"models/a2.glb"}}')).not.toBe(a);
    expect(manifestVersion('任意', 'v42')).toBe('v42');
  });

  it('只有当前版本的记录可用', () => {
    expect(recordValid({ version: 'abc' }, 'abc')).toBe(true);
    expect(recordValid({ version: 'old' }, 'abc')).toBe(false);
  });

  it('没有 IndexedDB 时直接下载', async () => {
    const body = new Uint8Array([1, 2, 3]).buffer;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'model/gltf-binary' } })));
    const misses = cacheStats.misses;
    const r = await fetchCached('/assets/models/a.glb', 'v1');
    expect(new Uint8Array(r.data)).toEqual(new Uint8Array([1, 2, 3]));
    expect(r.type).toBe('model/gltf-binary');
    expect(cacheStats.misses).toBe(misses + 1);
  });
});
