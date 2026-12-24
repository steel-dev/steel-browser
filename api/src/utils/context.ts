import { Page } from "puppeteer-core";
import {
  SessionData,
  IndexedDBDatabase,
  IndexedDBObjectStore,
  IndexedDBRecord,
  SessionStorageData,
  LocalStorageData,
} from "../services/context/types.js";
import { FastifyBaseLogger } from "fastify";
import { BrowserLauncherOptions } from "../types/index.js";
import path from "path";
import { isTargetClosedError } from "./target-closed.js";

// Storage extraction talks to the renderer, which can stop answering without ever
// rejecting, so bound each page rather than let one stall session teardown.
export const STORAGE_EXTRACTION_TIMEOUT_MS = 10_000;

export function safePageUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return "unknown";
  }
}

function emptySessionData(): SessionData {
  return { localStorage: {}, sessionStorage: {}, indexedDB: {} };
}

// "gone": the page closed before we could attach to it.
export type PageStorageOutcome = "ok" | "gone" | "failed" | "timed_out";

export interface PageStorage {
  data: SessionData;
  outcome: PageStorageOutcome;
}

function isPageGone(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return isTargetClosedError(err) || /no target with given id/i.test(message);
}

// Resolves to empty data if the renderer does not answer in time, and never rejects,
// so a single unresponsive page cannot fail the whole release.
export async function extractStorageForPageWithTimeout(
  page: Page,
  logger: FastifyBaseLogger,
  timeoutMs: number = STORAGE_EXTRACTION_TIMEOUT_MS,
): Promise<PageStorage> {
  let timer: NodeJS.Timeout | undefined;

  const attempt = extractStorageForPage(page, logger).then(
    (data): PageStorage => ({ data, outcome: "ok" }),
    (err: unknown): PageStorage => {
      logger.warn(`[CDPService] Error extracting storage for page: ${err}`);
      return { data: emptySessionData(), outcome: isPageGone(err) ? "gone" : "failed" };
    },
  );

  try {
    return await Promise.race([
      attempt,
      new Promise<PageStorage>((resolve) => {
        timer = setTimeout(() => {
          logger.warn(
            `[CDPService] Storage extraction timed out after ${timeoutMs}ms for ${safePageUrl(
              page,
            )}; skipping page`,
          );
          resolve({ data: emptySessionData(), outcome: "timed_out" });
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/**
 * Extract storage data for a single origin
 * @param client CDP session
 * @param origin Origin to process
 * @returns Storage data for the origin
 */
export async function extractStorageForPage(
  page: Page,
  logger: FastifyBaseLogger,
): Promise<SessionData> {
  const result: SessionData = {
    localStorage: {},
    sessionStorage: {},
    indexedDB: {},
  };

  // Skip pages that aren't valid or don't have a proper URL
  const url = page.url();
  if (!url || !url.startsWith("http")) {
    return result;
  }

  // Extract origin and domain from URL
  const origin = new URL(url).origin;
  const domain = new URL(url).hostname;

  const client = await page.target().createCDPSession();

  try {
    // Check if the page has a valid main frame
    const { frameTree } = await client.send("Page.getFrameTree").catch(() => ({ frameTree: null }));
    if (!frameTree) {
      logger.debug(`[CDPService] Page has no valid frame tree for ${domain}`);
      return result;
    }

    // Get localStorage using CDP
    try {
      const localStorageResponse = await client.send("DOMStorage.getDOMStorageItems", {
        storageId: { securityOrigin: origin, isLocalStorage: true },
      });

      if (localStorageResponse?.entries?.length) {
        result.localStorage![origin] = {};
        for (const [key, value] of localStorageResponse.entries) {
          result.localStorage![origin][key] = value;
        }
      }
    } catch (err) {
      // Lower log level to avoid flooding logs with expected errors
      logger.trace(`[CDPService] Could not get localStorage for ${domain}: ${err}`);
    }

    // Get sessionStorage (note: only works for active pages)
    try {
      const sessionStorageResponse = await client.send("DOMStorage.getDOMStorageItems", {
        storageId: { securityOrigin: origin, isLocalStorage: false },
      });

      if (sessionStorageResponse?.entries?.length) {
        result.sessionStorage![origin] = {};
        for (const [key, value] of sessionStorageResponse.entries) {
          result.sessionStorage![origin][key] = value;
        }
      }
    } catch (err) {
      // Lower log level to avoid flooding logs with expected errors
      logger.trace(`[CDPService] Could not get sessionStorage for ${domain}: ${err}`);
    }

    // Get IndexedDB databases
    try {
      const dbResponse = await client.send("IndexedDB.requestDatabaseNames", {
        securityOrigin: origin,
      });

      const databaseNames = dbResponse?.databaseNames || [];

      if (databaseNames.length) {
        result.indexedDB![origin] = [];

        // Process each database
        for (let dbIndex = 0; dbIndex < databaseNames.length; dbIndex++) {
          const dbName = databaseNames[dbIndex];

          // Create a properly structured database object
          const database: IndexedDBDatabase = {
            id: dbIndex,
            name: dbName,
            data: [],
          };

          // Get database schema
          const dbSchemaResponse = await client.send("IndexedDB.requestDatabase", {
            securityOrigin: origin,
            databaseName: dbName,
          });

          // Access object stores safely
          const objectStores = dbSchemaResponse?.databaseWithObjectStores?.objectStores || [];

          // Process each object store
          for (let storeIndex = 0; storeIndex < objectStores.length; storeIndex++) {
            const store = objectStores[storeIndex];

            // Create a properly structured object store
            const objectStore: IndexedDBObjectStore = {
              id: storeIndex,
              name: store.name,
              records: [],
            };

            // Paginate through all records
            let hasMoreData = true;
            let skipCount = 0;
            const pageSize = 1000;

            while (hasMoreData) {
              const dataResponse = await client.send("IndexedDB.requestData", {
                securityOrigin: origin,
                databaseName: dbName,
                objectStoreName: store.name,
                indexName: "", // Empty string means use primary key
                skipCount,
                pageSize,
              });

              // Add the retrieved data
              const objectStoreData = dataResponse?.objectStoreDataEntries || [];
              if (objectStoreData.length) {
                // Map the data to the correct record format
                const records: IndexedDBRecord[] = objectStoreData.map((entry) => ({
                  key: entry.key,
                  value: entry.value,
                  // TODO: Add blob files
                }));

                objectStore.records.push(...records);
              }

              // Check if we need to continue pagination
              hasMoreData = !!dataResponse?.hasMore;
              skipCount += objectStoreData.length;

              // Safety check to prevent infinite loops
              if (objectStoreData.length === 0) break;
            }

            // Add the object store to the database
            database.data.push(objectStore);
          }

          // Add the database to the result
          result.indexedDB![origin].push(database);
        }
      }
    } catch (err) {
      // Lower log level to avoid flooding logs with expected errors
      logger.trace(`[CDPService] Could not get IndexedDB for ${domain}: ${err}`);
    }
  } finally {
    // Always ensure the client session is detached
    await client.detach().catch(() => {});
  }

  return result;
}

export const injectStorageOnNewDocument = async (
  page: Page,
  storageByOrigin: Map<
    string,
    {
      localStorage?: LocalStorageData;
      sessionStorage?: SessionStorageData;
      indexedDB?: IndexedDBDatabase[];
    }
  >,
) => {
  const storage: Record<
    string,
    { localStorage?: LocalStorageData; sessionStorage?: SessionStorageData }
  > = {};
  for (const [origin, { localStorage, sessionStorage }] of storageByOrigin) {
    if (localStorage || sessionStorage) {
      storage[origin] = { localStorage, sessionStorage };
    }
  }
  if (Object.keys(storage).length === 0) return;

  await page.evaluateOnNewDocument((storage) => {
    if (window.top !== window) return;
    const items = storage[location.origin];
    if (!items) return;
    for (const [area, values] of [
      ["localStorage", items.localStorage],
      ["sessionStorage", items.sessionStorage],
    ] as const) {
      for (const [key, value] of Object.entries(values ?? {})) {
        try {
          if (typeof value === "string") {
            window[area].setItem(key, value);
          }
        } catch (e) {
          console.error(`Error setting ${area}: ${e}`);
        }
      }
    }
  }, storage);
};

// Create our frameNavigated handler
export const handleFrameNavigated = async (
  frame: any,
  storageByOrigin: Map<
    string,
    {
      localStorage?: LocalStorageData;
      sessionStorage?: SessionStorageData;
      indexedDB?: IndexedDBDatabase[];
    }
  >,
  logger: FastifyBaseLogger,
) => {
  // Only process top-level frames
  if (frame.parentFrame()) return;

  try {
    const url = frame.url();
    if (!url || !url.startsWith("http")) return;

    // Extract the origin from the URL
    const origin = new URL(url).origin;

    // Check if we have storage for this origin
    const storage = storageByOrigin.get(origin);
    if (!storage) return;

    logger.debug(`[CDPService] Injecting storage for navigated origin: ${origin}`);

    // Set IndexedDB if available
    if (storage.indexedDB && storage.indexedDB.length > 0) {
      for (const database of storage.indexedDB) {
        if (!database.name || !database.data) continue;

        // Create a store map for this database
        const storeMap = {};

        for (const store of database.data) {
          if (!store.name || !store.records || store.records.length === 0) continue;

          storeMap[store.name] = store.records.map((record) => {
            try {
              // Parse the key and value if they're stored as strings
              const parsedKey =
                typeof record.key === "string" ? JSON.parse(record.key) : record.key;
              const parsedValue =
                typeof record.value === "string" ? JSON.parse(record.value) : record.value;
              return { key: parsedKey, value: parsedValue };
            } catch (e) {
              // Fall back to original values if parsing fails
              return { key: record.key, value: record.value };
            }
          });
        }

        if (Object.keys(storeMap).length === 0) continue;

        await frame.evaluate(
          async (dbName, stores) => {
            return new Promise((resolve, reject) => {
              try {
                const openRequest = indexedDB.open(dbName, 1);

                openRequest.onupgradeneeded = function (event) {
                  const db = (event.target as IDBOpenDBRequest).result;

                  // Create object stores from our data
                  for (const storeName of Object.keys(stores)) {
                    if (!db.objectStoreNames.contains(storeName)) {
                      db.createObjectStore(storeName, { keyPath: "key" });
                    }
                  }
                };

                openRequest.onsuccess = function (event) {
                  const db = (event.target as IDBOpenDBRequest).result;
                  let completedStores = 0;
                  const totalStores = Object.keys(stores).length;

                  for (const [storeName, storeData] of Object.entries(stores)) {
                    if (!db.objectStoreNames.contains(storeName)) {
                      // Skip if object store doesn't exist and can't be created
                      completedStores++;
                      continue;
                    }

                    const transaction = db.transaction(storeName, "readwrite");
                    const objectStore = transaction.objectStore(storeName);

                    // Add all items
                    for (const item of storeData as any[]) {
                      try {
                        objectStore.put(item);
                      } catch (e) {
                        console.error(`Error adding item to IndexedDB: ${e}`);
                      }
                    }

                    transaction.oncomplete = function () {
                      completedStores++;
                      if (completedStores === totalStores) {
                        resolve(true);
                      }
                    };

                    transaction.onerror = function (err) {
                      console.error(`Transaction error: ${err}`);
                      completedStores++;
                      if (completedStores === totalStores) {
                        resolve(false);
                      }
                    };
                  }

                  // Handle case with no stores
                  if (totalStores === 0) {
                    resolve(true);
                  }
                };

                openRequest.onerror = function (event) {
                  reject(`Error opening IndexedDB: ${(event.target as IDBOpenDBRequest).error}`);
                };
              } catch (e) {
                reject(`IndexedDB restore error: ${e}`);
              }
            });
          },
          database.name,
          storeMap,
        );
      }
    }
  } catch (err) {
    logger.error(`[CDPService] Error injecting storage during navigation: ${err}`);
  }
};

// Older versions saved storage from open pages under a bare hostname ("example.com"),
// while restore looks it up by origin. Map such keys to both schemes, and apply keys
// that are already origins last so they win for the same site.
function entriesByOrigin<T>(record: Record<string, T>): [string, T][] {
  const legacy: [string, T][] = [];
  const origins: [string, T][] = [];
  for (const [key, value] of Object.entries(record)) {
    if (key.includes("://")) origins.push([key, value]);
    else legacy.push([`https://${key}`, value], [`http://${key}`, value]);
  }
  return [...legacy, ...origins];
}

/**
 * Organizes session storage data by origin for efficient lookup
 * @param context Session context data from BrowserLauncherOptions
 * @returns Map of origins to their storage data
 */
export function groupSessionStorageByOrigin(
  context?: BrowserLauncherOptions["sessionContext"],
): Map<
  string,
  {
    localStorage?: LocalStorageData;
    sessionStorage?: SessionStorageData;
    indexedDB?: IndexedDBDatabase[];
  }
> {
  const result = new Map<
    string,
    {
      localStorage?: LocalStorageData;
      sessionStorage?: SessionStorageData;
      indexedDB?: IndexedDBDatabase[];
    }
  >();

  if (!context) return result;

  if (context.localStorage) {
    for (const [domain, storage] of entriesByOrigin(context.localStorage)) {
      if (!result.has(domain)) {
        result.set(domain, {});
      }
      result.get(domain)!.localStorage = storage;
    }
  }

  if (context.sessionStorage) {
    for (const [domain, storage] of entriesByOrigin(context.sessionStorage)) {
      if (!result.has(domain)) {
        result.set(domain, {});
      }
      result.get(domain)!.sessionStorage = storage;
    }
  }

  if (context.indexedDB) {
    for (const [domain, databases] of entriesByOrigin(context.indexedDB)) {
      if (!result.has(domain)) {
        result.set(domain, {});
      }
      result.get(domain)!.indexedDB = databases;
    }
  }

  return result;
}

/**
 * Helper to get Chrome profile paths in a cross-platform way
 * Takes into account different Chrome profile directory structures
 */
export function getProfilePath(userDataDir: string, ...pathSegments: string[]): string {
  // Chrome profile directories vary by platform and version
  // Both "Default" and "Profile 1" are standard locations
  const possibleProfileDirs = ["Default", "Profile 1"];

  // First check if the userDataDir already includes a profile directory
  const dirName = path.basename(userDataDir);
  if (possibleProfileDirs.includes(dirName)) {
    // userDataDir already points to a profile directory
    return path.join(userDataDir, ...pathSegments);
  }

  const defaultPath = path.join(userDataDir, "Default", ...pathSegments);

  return defaultPath;
}

/**
 * Deep merge two objects, with the second object taking precedence.
 * Arrays are replaced entirely, not merged.
 */
export function deepMerge<T = any>(target: T, source: Partial<T>): T {
  if (typeof target !== "object" || target === null) {
    return source as T;
  }
  if (typeof source !== "object" || source === null) {
    return target;
  }

  const result = { ...target };

  for (const key in source) {
    if (source.hasOwnProperty(key)) {
      const sourceValue = source[key];
      const targetValue = (result as any)[key];

      if (typeof sourceValue === "object" && sourceValue !== null && !Array.isArray(sourceValue)) {
        (result as any)[key] = deepMerge(targetValue, sourceValue);
      } else {
        (result as any)[key] = sourceValue;
      }
    }
  }

  return result;
}
