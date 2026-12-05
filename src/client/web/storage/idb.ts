export type WebStoreName =
  | "files"
  | "baselines"
  | "sync_meta"
  | "media_blobs"
  | "chat_sessions"
  | "chat_messages"
  | "chat_doc_cache";

const ALL_STORES: WebStoreName[] = [
  "files",
  "baselines",
  "sync_meta",
  "media_blobs",
  "chat_sessions",
  "chat_messages",
  "chat_doc_cache",
];

const DB_NAME = "mize-web-v1";
const DB_VERSION = 1;

export interface WebKVStore {
  get<T>(store: WebStoreName, key: string): Promise<T | undefined>;
  put<T>(store: WebStoreName, key: string, value: T): Promise<void>;
  delete(store: WebStoreName, key: string): Promise<void>;
  listByPrefix<T>(store: WebStoreName, prefix: string): Promise<Array<{ key: string; value: T }>>;
  deleteByPrefix(store: WebStoreName, prefix: string): Promise<void>;
  clearAll(): Promise<void>;
}

export function createMemoryKVStore(): WebKVStore {
  const tables = new Map<WebStoreName, Map<string, unknown>>();
  for (const name of ALL_STORES) {
    tables.set(name, new Map());
  }

  return {
    async get<T>(store: WebStoreName, key: string): Promise<T | undefined> {
      return tables.get(store)?.get(key) as T | undefined;
    },
    async put<T>(store: WebStoreName, key: string, value: T): Promise<void> {
      tables.get(store)?.set(key, value);
    },
    async delete(store: WebStoreName, key: string): Promise<void> {
      tables.get(store)?.delete(key);
    },
    async listByPrefix<T>(
      store: WebStoreName,
      prefix: string
    ): Promise<Array<{ key: string; value: T }>> {
      const map = tables.get(store);
      if (!map) return [];
      const out: Array<{ key: string; value: T }> = [];
      map.forEach((value, key) => {
        if (!prefix || key.startsWith(prefix)) {
          out.push({ key, value: value as T });
        }
      });
      return out;
    },
    async deleteByPrefix(store: WebStoreName, prefix: string): Promise<void> {
      const map = tables.get(store);
      if (!map) return;
      const toDelete: string[] = [];
      map.forEach((_val, key) => {
        if (!prefix || key.startsWith(prefix)) toDelete.push(key);
      });
      for (const key of toDelete) map.delete(key);
    },
    async clearAll(): Promise<void> {
      tables.forEach((m) => m.clear());
    },
  };
}

function openMizeIndexedDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ALL_STORES) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name);
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed opening IndexedDB"));
  });
}

export function createIndexedDbKVStore(): WebKVStore {
  if (typeof indexedDB === "undefined") {
    return createMemoryKVStore();
  }
  let dbPromise: Promise<IDBDatabase> | null = null;
  const getDb = () => {
    if (!dbPromise) dbPromise = openMizeIndexedDb();
    return dbPromise;
  };

  async function runTx<T>(
    storeName: WebStoreName,
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    const db = await getDb();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB operation failed"));
    });
  }

  return {
    async get<T>(storeName: WebStoreName, key: string): Promise<T | undefined> {
      return runTx<T | undefined>(storeName, "readonly", (s) => s.get(key));
    },
    async put<T>(storeName: WebStoreName, key: string, value: T): Promise<void> {
      await runTx(storeName, "readwrite", (s) => s.put(value, key));
    },
    async delete(storeName: WebStoreName, key: string): Promise<void> {
      await runTx(storeName, "readwrite", (s) => s.delete(key));
    },
    async listByPrefix<T>(
      storeName: WebStoreName,
      prefix: string
    ): Promise<Array<{ key: string; value: T }>> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        const range = prefix
          ? IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, false)
          : undefined;
        const req = store.openCursor(range);
        const out: Array<{ key: string; value: T }> = [];
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            resolve(out);
            return;
          }
          out.push({ key: String(cursor.key), value: cursor.value as T });
          cursor.continue();
        };
        req.onerror = () => reject(req.error ?? new Error("IndexedDB cursor failed"));
      });
    },
    async deleteByPrefix(storeName: WebStoreName, prefix: string): Promise<void> {
      const db = await getDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        const range = prefix
          ? IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, false)
          : undefined;
        const req = store.openCursor(range);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          cursor.delete();
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
      });
    },
    async clearAll(): Promise<void> {
      const db = await getDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(ALL_STORES, "readwrite");
        for (const name of ALL_STORES) {
          tx.objectStore(name).clear();
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB clear failed"));
      });
    },
  };
}
