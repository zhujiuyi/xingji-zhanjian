/**
 * 资源本地缓存（《技术方案》2 章“本地缓存：IndexedDB”）：模型、贴图等静态资源第一次从网络下载后存进 IndexedDB，
 * 第二次进入直接从本地读，不再走网络。
 *
 * 键 = 资源 URL；每条记录带“内容版本”（manifest.json 的版本，见 manifestVersion）。
 * 版本不同的记录视为失效：读取时忽略，进入游戏时整批清理（prune）。
 * 浏览器不支持 IndexedDB（隐私模式、测试环境）时自动退回直接下载。
 */

const DB_NAME = 'xj-asset-cache';
const STORE = 'files';

interface CacheRecord {
  url: string;
  version: string;
  type: string;
  data: ArrayBuffer;
}

/** 命中统计（开发面板和测量用）。 */
export const cacheStats = { hits: 0, misses: 0, bytesFromCache: 0, bytesFromNetwork: 0 };

/**
 * 清单内容版本：清单自带 version 字段时用它，否则对清单原文做 FNV-1a 哈希（32 位，十六进制）。
 * 清单内容一变（新增、替换素材），版本就变，旧缓存整批失效。
 */
export function manifestVersion(text: string, explicit?: unknown): string {
  if (typeof explicit === 'string' && explicit) return explicit;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** 一条缓存记录在当前版本下是否可用。 */
export const recordValid = (rec: { version: string } | undefined, version: string): boolean => !!rec && rec.version === version;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'url' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function getRecord(url: string): Promise<CacheRecord | undefined> {
  const db = await openDb();
  if (!db) return undefined;
  try {
    return (await request(db.transaction(STORE, 'readonly').objectStore(STORE).get(url))) as CacheRecord | undefined;
  } catch {
    return undefined;
  }
}

async function putRecord(rec: CacheRecord): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await request(db.transaction(STORE, 'readwrite').objectStore(STORE).put(rec));
  } catch {
    // 配额不足等：不缓存，不影响游戏
  }
}

/** 删除不是当前版本的记录（进入游戏、读到清单后调用一次）。返回删除条数。 */
export async function pruneCache(version: string): Promise<number> {
  const db = await openDb();
  if (!db) return 0;
  return new Promise((resolve) => {
    let removed = 0;
    try {
      const tx = db.transaction(STORE, 'readwrite');
      const cursorReq = tx.objectStore(STORE).openCursor();
      cursorReq.onsuccess = () => {
        const c = cursorReq.result;
        if (!c) return;
        if (!recordValid(c.value as CacheRecord, version)) {
          c.delete();
          removed++;
        }
        c.continue();
      };
      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => resolve(removed);
    } catch {
      resolve(removed);
    }
  });
}

/** 清空整个缓存（设置里“清除本地缓存”）。 */
export async function clearCache(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await request(db.transaction(STORE, 'readwrite').objectStore(STORE).clear());
  } catch {
    // 忽略
  }
}

/**
 * 读取资源：当前版本有缓存就直接返回，否则下载并写入缓存。
 * version 为空（清单没读到）时不读不写缓存。
 */
export async function fetchCached(url: string, version: string): Promise<{ data: ArrayBuffer; type: string }> {
  if (version) {
    const rec = await getRecord(url);
    if (rec && recordValid(rec, version)) {
      cacheStats.hits++;
      cacheStats.bytesFromCache += rec.data.byteLength;
      return { data: rec.data, type: rec.type };
    }
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const data = await r.arrayBuffer();
  const type = r.headers.get('content-type') ?? '';
  // 开发服务器对不存在的文件回退成 index.html：不能当资源缓存
  if (type.includes('text/html')) throw new Error(`not found ${url}`);
  cacheStats.misses++;
  cacheStats.bytesFromNetwork += data.byteLength;
  if (version) void putRecord({ url, version, type, data });
  return { data, type };
}
