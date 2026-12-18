export const DOWNLOAD_DATABASE = "musicdeck-downloads";
export const DOWNLOAD_STORES = ["media", "manifest", "queue", "collections", "policies", "settings", "chunks"] as const;
export type DownloadStore = typeof DOWNLOAD_STORES[number];

export function downloadKey(owner: string, id: string): string { return JSON.stringify([owner, id]); }

let cachedFactory: IDBFactory | null = null;
let cachedDbPromise: Promise<IDBDatabase> | null = null;
let cachedDb: IDBDatabase | null = null;

export function closeDownloadDatabase(): void {
  const db = cachedDb;
  cachedDb = null;
  cachedDbPromise = null;
  cachedFactory = null;
  try { db?.close(); } catch { /* Ignore already-closed handles. */ }
}

export function openDownloadDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("Offline audio storage is unavailable. Use a browser with IndexedDB on HTTPS or localhost."));
  if (cachedFactory !== indexedDB) closeDownloadDatabase();
  if (cachedDb) return Promise.resolve(cachedDb);
  if (cachedDbPromise) return cachedDbPromise;
  const factory = indexedDB;
  cachedFactory = factory;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DOWNLOAD_DATABASE, 2);
    let blocked = false;
    request.onupgradeneeded = () => {
      for (const name of DOWNLOAD_STORES) {
        if (request.result.objectStoreNames.contains(name)) continue;
        const store = request.result.createObjectStore(name, { keyPath: "key" });
        store.createIndex("owner", "owner");
        if (name === "chunks") store.createIndex("jobKey", "jobKey");
      }
    };
    request.onerror = () => {
      if (cachedDbPromise === opening) cachedDbPromise = null;
      reject(request.error ?? new Error("Could not open downloads storage."));
    };
    request.onblocked = () => {
      blocked = true;
      if (cachedDbPromise === opening) cachedDbPromise = null;
      reject(new Error("Close other MusicDeck tabs to upgrade offline storage."));
    };
    request.onsuccess = () => {
      const db = request.result;
      const invalidate = () => {
        if (cachedDb === db) cachedDb = null;
        if (cachedDbPromise === opening) cachedDbPromise = null;
      };
      db.onversionchange = () => { invalidate(); db.close(); };
      db.onclose = invalidate;
      if (blocked) { invalidate(); db.close(); }
      else { cachedDb = db; resolve(db); }
    };
  });
  cachedDbPromise = opening;
  return opening;
}

/** No network, hashing or other asynchronous work may run inside this callback. */
export async function downloadTransaction<T>(stores: DownloadStore[], mode: IDBTransactionMode,
  operation: (tx: IDBTransaction, result: (value: T) => void) => void): Promise<T> {
  const run = async (): Promise<T> => {
    const db = await openDownloadDatabase();
    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try { tx = db.transaction(stores, mode); }
      catch (error) {
        closeDownloadDatabase();
        reject(error);
        return;
      }
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("Offline storage transaction failed."));
      try { operation(tx, (value) => { result = value; }); }
      catch (error) { tx.abort(); reject(error); }
    });
  };
  try {
    return await run();
  } catch (error) {
    if (error instanceof DOMException && error.name === "InvalidStateError") {
      closeDownloadDatabase();
      return run();
    }
    throw error;
  }
}

export function readDownload<T>(store: DownloadStore, key: string): Promise<T | undefined> {
  return downloadTransaction([store], "readonly", (tx, done) => {
    const request = tx.objectStore(store).get(key);
    request.onsuccess = () => done(request.result);
  });
}
export function listDownloads<T>(store: DownloadStore, owner: string): Promise<T[]> {
  return downloadTransaction([store], "readonly", (tx, done) => {
    const request = tx.objectStore(store).index("owner").getAll(owner);
    request.onsuccess = () => done(request.result);
  });
}
