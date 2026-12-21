type Entry<T> = { at: number; value?: T; promise?: Promise<T> };

/**
 * Short-lived resource cache with in-flight Promise deduplication and failure
 * eviction. Mirrors Grafana Signal Explorer's catalog cache: failed requests
 * are never retained, so a retry actually hits the network.
 */
export class ResourceCache<T> {
  private entries = new Map<string, Entry<T>>();
  constructor(private ttlMs = 5 * 60_000, private maxEntries = 40) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  load(key: string, fetcher: () => Promise<T>): Promise<T> {
    const hit = this.get(key);
    if (hit !== undefined) return Promise.resolve(hit);
    const pending = this.entries.get(key)?.promise;
    if (pending) return pending;
    const promise = fetcher()
      .then((value) => {
        this.put(key, value);
        return value;
      })
      .catch((err) => {
        const current = this.entries.get(key);
        if (current?.promise === promise) this.entries.delete(key);
        throw err;
      });
    this.entries.set(key, { at: Date.now(), promise });
    this.trim();
    return promise;
  }

  put(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { at: Date.now(), value });
    this.trim();
  }

  clear(prefix = ''): void {
    if (!prefix) {
      this.entries.clear();
      return;
    }
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  private trim(): void {
    while (this.entries.size > this.maxEntries) {
      const first = this.entries.keys().next().value as string | undefined;
      if (first === undefined) break;
      this.entries.delete(first);
    }
  }
}

export const metricCatalogCache = new ResourceCache<import('../data/metricPromApi').CatalogPage>(5 * 60_000, 20);
export const metricMetadataCache = new ResourceCache<import('../data/metricPromApi').MetricMetadata>(5 * 60_000, 100);

