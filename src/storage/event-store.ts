import fs from 'fs/promises';
import path from 'path';

export interface Event {
  timestamp: Date;
  type: string;
  data: any;
}

/**
 * Append-only JSONL event store with serialized writes and torn-tail recovery.
 */
export class EventStore {
  private filePath: string;
  private writeHandle: fs.FileHandle | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  getFilePath(): string {
    return this.filePath;
  }

  async init(): Promise<void> {
    if (this.writeHandle) return;
    // Ensure directory exists
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });

    // Open file for appending
    this.writeHandle = await fs.open(this.filePath, 'a');
  }

  async appendEvent(event: Event): Promise<void> {
    const runWrite = async () => {
      if (!this.writeHandle) {
        throw new Error('EventStore not initialized');
      }

      const line = JSON.stringify({
        ...event,
        timestamp: event.timestamp.toISOString()
      }) + '\n';

      await this.writeHandle.write(line);
      await this.writeHandle.sync();
    };

    const next = this.writeQueue.then(runWrite, runWrite);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  async loadEvents(): Promise<Event[]> {
    // Wait for any in-flight writes to settle before reading
    await this.writeQueue;

    try {
      const content = await fs.readFile(this.filePath, 'utf-8');
      if (!content.trim()) return [];

      const rawLines = content.split('\n');
      // Find index of the last non-empty line
      let lastNonEmptyIdx = rawLines.length - 1;
      while (lastNonEmptyIdx >= 0 && rawLines[lastNonEmptyIdx].trim() === '') {
        lastNonEmptyIdx--;
      }

      const events: Event[] = [];
      for (let i = 0; i <= lastNonEmptyIdx; i++) {
        const line = rawLines[i];
        if (!line.trim()) continue;

        try {
          const event = JSON.parse(line);
          events.push({
            ...event,
            timestamp: new Date(event.timestamp)
          });
        } catch (parseErr) {
          if (i === lastNonEmptyIdx) {
            // Quarantine torn trailing line and truncate the main log cleanly
            await this.quarantineTornTrailingLine(rawLines.slice(0, i), line);
          } else {
            throw parseErr;
          }
        }
      }

      return events;
    } catch (error: any) {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  private async quarantineTornTrailingLine(validPrecedingLines: string[], tornLine: string): Promise<void> {
    const quarantinePath = `${this.filePath}.corrupted`;
    const record = `[${new Date().toISOString()}] ${tornLine}\n`;
    await fs.appendFile(quarantinePath, record, 'utf-8');

    const validContent = validPrecedingLines.length > 0
      ? validPrecedingLines.join('\n') + '\n'
      : '';
    const validByteLength = Buffer.byteLength(validContent, 'utf-8');
    await fs.truncate(this.filePath, validByteLength);
  }

  async close(): Promise<void> {
    await this.writeQueue;
    if (this.writeHandle) {
      const handle = this.writeHandle;
      this.writeHandle = null;
      await handle.close();
    }
  }
}

/**
 * Manages event stores sharded by ID (e.g., by submission) with bounded LRU
 * FileHandle eviction to prevent EMFILE descriptor exhaustion.
 */
export class ShardedEventStore {
  private basePath: string;
  private maxOpenStores: number;
  private stores: Map<string, EventStore> = new Map();
  private pendingInits: Map<string, Promise<EventStore>> = new Map();
  private activeOps: Map<string, number> = new Map();

  constructor(basePath: string, maxOpenStores = 128) {
    if (!Number.isInteger(maxOpenStores) || maxOpenStores < 1) {
      throw new Error('maxOpenStores must be a positive integer');
    }
    this.basePath = basePath;
    this.maxOpenStores = maxOpenStores;
  }

  getOpenStoreCount(): number {
    return this.stores.size;
  }

  private getShardPath(id: string, filename: string): string {
    // Shard by first 2 chars of UUID
    const shard = id.substring(0, 2);
    return path.join(this.basePath, shard, id, filename);
  }

  private touch(key: string, store: EventStore): void {
    this.stores.delete(key);
    this.stores.set(key, store);
  }

  private async evictIfNeeded(): Promise<void> {
    while (this.stores.size > this.maxOpenStores) {
      let evictKey: string | null = null;
      for (const candidateKey of this.stores.keys()) {
        if ((this.activeOps.get(candidateKey) || 0) === 0) {
          evictKey = candidateKey;
          break;
        }
      }
      if (!evictKey) {
        // All currently cached stores have in-flight operations; retry after they finish
        break;
      }
      const evicted = this.stores.get(evictKey)!;
      this.stores.delete(evictKey);
      await evicted.close();
    }
  }

  async getStore(id: string, filename: string): Promise<EventStore> {
    const key = `${id}:${filename}`;

    const existing = this.stores.get(key);
    if (existing) {
      this.touch(key, existing);
      return existing;
    }

    const pending = this.pendingInits.get(key);
    if (pending) {
      return pending;
    }

    const initPromise = (async () => {
      const store = new EventStore(this.getShardPath(id, filename));
      await store.init();
      this.stores.set(key, store);
      await this.evictIfNeeded();
      return store;
    })();

    this.pendingInits.set(key, initPromise);
    try {
      return await initPromise;
    } finally {
      this.pendingInits.delete(key);
    }
  }

  async appendEvent(id: string, filename: string, event: Event): Promise<void> {
    const key = `${id}:${filename}`;
    this.activeOps.set(key, (this.activeOps.get(key) || 0) + 1);
    try {
      const store = await this.getStore(id, filename);
      await store.appendEvent(event);
    } finally {
      const remaining = (this.activeOps.get(key) || 1) - 1;
      if (remaining <= 0) {
        this.activeOps.delete(key);
      } else {
        this.activeOps.set(key, remaining);
      }
      await this.evictIfNeeded();
    }
  }

  async loadEvents(id: string, filename: string): Promise<Event[]> {
    const key = `${id}:${filename}`;
    this.activeOps.set(key, (this.activeOps.get(key) || 0) + 1);
    try {
      const store = await this.getStore(id, filename);
      return await store.loadEvents();
    } finally {
      const remaining = (this.activeOps.get(key) || 1) - 1;
      if (remaining <= 0) {
        this.activeOps.delete(key);
      } else {
        this.activeOps.set(key, remaining);
      }
      await this.evictIfNeeded();
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all(Array.from(this.pendingInits.values()).map(p => p.catch(() => {})));
    const allStores = Array.from(this.stores.values());
    this.stores.clear();
    await Promise.all(allStores.map(store => store.close()));
  }
}

