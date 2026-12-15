import { describe, expect, it, vi } from 'vitest';
import { createTypedCollection } from '../storage.js';
import type { PluginCollectionAPI } from '../types.js';

describe('createTypedCollection', () => {
  it('forwards every operation and filter/options to the raw collection', async () => {
    const raw: PluginCollectionAPI = {
      find: vi.fn(async () => [{ _id: '1' }]),
      findOne: vi.fn(async () => ({ _id: '1' })),
      insert: vi.fn(async (doc) => ({ _id: '2', ...doc })),
      update: vi.fn(async () => 1),
      delete: vi.fn(async () => 1),
      count: vi.fn(async () => 1),
    };
    const collection = createTypedCollection<{ name: string }>('items', raw);

    expect(await collection.find({ name: 'a' }, { limit: 5, sort: { name: 1 } })).toEqual([{ _id: '1' }]);
    expect(raw.find).toHaveBeenCalledWith({ name: 'a' }, { limit: 5, sort: { name: 1 } });
    expect(await collection.findOne({ name: 'a' })).toEqual({ _id: '1' });
    expect(await collection.insert({ name: 'b' })).toMatchObject({ name: 'b' });
    expect(await collection.update({ name: 'a' }, { $set: { name: 'c' } })).toBe(1);
    expect(raw.update).toHaveBeenCalledWith({ name: 'a' }, { $set: { name: 'c' } });
    expect(await collection.delete({ name: 'a' })).toBe(1);
    expect(await collection.count({ name: 'a' })).toBe(1);
    expect(raw.count).toHaveBeenCalledWith({ name: 'a' });
  });
});
