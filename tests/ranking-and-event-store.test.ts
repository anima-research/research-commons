import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { EventStore, ShardedEventStore } from '../src/storage/event-store.ts';
import { RankingStore } from '../src/services/ranking-store.ts';

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-test-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('RankingStore updateRankingSystem', () => {
  test('preserves existing criterion IDs on update (by ID and by name fallback) and persists across reload', async () => {
    await withTempDir(async (dir) => {
      const store = new RankingStore(dir);
      await store.init();

      const system = await store.createRankingSystem(
        'Quality Rubric',
        'Initial description',
        'model-behavior',
        'public',
        'user-1',
        [
          { name: 'Clarity', description: 'Is it clear?', scale_type: 'numeric', scale_min: 1, scale_max: 5 },
          { name: 'Depth', description: 'Is it deep?', scale_type: 'numeric', scale_min: 1, scale_max: 5 },
          { name: 'Obsolete', description: 'Will be removed', scale_type: 'boolean' },
        ]
      );

      const initialCriteria = await store.getCriteriaForSystem(system.id);
      expect(initialCriteria.length).toBe(3);
      const clarityId = initialCriteria[0].id;
      const depthId = initialCriteria[1].id;
      const obsoleteId = initialCriteria[2].id;

      // Update: match Clarity by explicit ID (even with renamed name), match Depth by name without ID,
      // remove Obsolete, add Novelty, and reorder Depth ahead of Clarity.
      await store.updateRankingSystem(
        system.id,
        'Quality Rubric v2',
        'Updated description',
        'model-behavior',
        'expert-only',
        [
          { name: 'Depth', description: 'Updated depth desc', scale_type: 'numeric', scale_min: 1, scale_max: 10 },
          { id: clarityId, name: 'Clarity & Precision', description: 'Updated clarity', scale_type: 'numeric', scale_min: 1, scale_max: 5 },
          { name: 'Novelty', description: 'New criterion', scale_type: 'boolean' },
        ]
      );

      const updatedCriteria = await store.getCriteriaForSystem(system.id);
      expect(updatedCriteria.length).toBe(3);
      expect(updatedCriteria[0].id).toBe(depthId);
      expect(updatedCriteria[0].scale_max).toBe(10);
      expect(updatedCriteria[1].id).toBe(clarityId);
      expect(updatedCriteria[1].name).toBe('Clarity & Precision');
      expect(updatedCriteria[2].name).toBe('Novelty');
      expect(updatedCriteria[2].id).not.toBe(obsoleteId);
      expect(await store.getCriterion(obsoleteId)).toBeNull();

      await store.close();

      // Reload from JSONL event logs and verify exact same IDs, order, and updated fields
      const reloaded = new RankingStore(dir);
      await reloaded.init();
      const reloadedCriteria = await reloaded.getCriteriaForSystem(system.id);
      expect(reloadedCriteria.map(c => c.id)).toEqual(updatedCriteria.map(c => c.id));
      expect(reloadedCriteria[0].description).toBe('Updated depth desc');
      expect(reloadedCriteria[1].name).toBe('Clarity & Precision');
      expect(await reloaded.getCriterion(obsoleteId)).toBeNull();
      await reloaded.close();
    });
  });
});

describe('EventStore concurrency and torn-line recovery', () => {
  test('serializes concurrent appendEvent calls in strict FIFO order without corruption', async () => {
    await withTempDir(async (dir) => {
      const store = new EventStore(path.join(dir, 'events.jsonl'));
      await store.init();

      const count = 40;
      const writes = Array.from({ length: count }, (_, seq) =>
        store.appendEvent({
          timestamp: new Date(1700000000000 + seq * 1000),
          type: 'test_event',
          data: { seq, payload: 'x'.repeat(200) },
        })
      );

      await Promise.all(writes);
      const events = await store.loadEvents();
      expect(events.length).toBe(count);
      expect(events.map(e => e.data.seq)).toEqual(Array.from({ length: count }, (_, i) => i));
      await store.close();
    });
  });

  test('quarantines torn trailing JSONL line on loadEvents and allows subsequent clean appends', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'events.jsonl');
      const validLine1 = JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', type: 'ok', data: { n: 1 } });
      const validLine2 = JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'ok', data: { n: 2 } });
      const tornTail = '{"timestamp":"2026-01-01T00:00:02.000Z","type":"partial","data":{"trunc';

      await fs.writeFile(filePath, `${validLine1}\n${validLine2}\n${tornTail}`, 'utf-8');

      const store = new EventStore(filePath);
      await store.init();

      const loaded = await store.loadEvents();
      expect(loaded.length).toBe(2);
      expect(loaded.map(e => e.data.n)).toEqual([1, 2]);

      // Quarantined line should be preserved in .corrupted file
      const quarantined = await fs.readFile(`${filePath}.corrupted`, 'utf-8');
      expect(quarantined).toContain(tornTail);

      // Appending after recovery must produce valid JSONL
      await store.appendEvent({
        timestamp: new Date('2026-01-01T00:00:03.000Z'),
        type: 'ok',
        data: { n: 3 },
      });

      const reloaded = await store.loadEvents();
      expect(reloaded.length).toBe(3);
      expect(reloaded.map(e => e.data.n)).toEqual([1, 2, 3]);
      await store.close();
    });
  });

  test('still throws on corrupted non-trailing mid-file line', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'mid-corrupt.jsonl');
      const valid1 = JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', type: 'ok', data: { n: 1 } });
      const badMid = '{"corrupt';
      const valid2 = JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'ok', data: { n: 2 } });
      await fs.writeFile(filePath, `${valid1}\n${badMid}\n${valid2}\n`, 'utf-8');

      const store = new EventStore(filePath);
      await store.init();
      await expect(store.loadEvents()).rejects.toThrow();
      await store.close();
    });
  });
});

describe('ShardedEventStore bounded LRU FileHandle eviction', () => {
  test('caps open stores to maxOpenStores while preserving all persisted data', async () => {
    await withTempDir(async (dir) => {
      const maxOpen = 3;
      const sharded = new ShardedEventStore(dir, maxOpen);

      for (let i = 0; i < 10; i++) {
        const id = `0${i}-submission-${i}`;
        await sharded.appendEvent(id, 'events.jsonl', {
          timestamp: new Date(),
          type: 'created',
          data: { index: i },
        });
        expect(sharded.getOpenStoreCount()).toBeLessThanOrEqual(maxOpen);
      }

      // Evicted shards must reopen cleanly and return their events
      for (let i = 0; i < 10; i++) {
        const id = `0${i}-submission-${i}`;
        const events = await sharded.loadEvents(id, 'events.jsonl');
        expect(events.length).toBe(1);
        expect(events[0].data.index).toBe(i);
        expect(sharded.getOpenStoreCount()).toBeLessThanOrEqual(maxOpen);
      }

      await sharded.closeAll();
      expect(sharded.getOpenStoreCount()).toBe(0);
    });
  });
});
