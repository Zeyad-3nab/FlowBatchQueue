import { describe, expect, it } from 'vitest';
import { Harness } from '../test/system-harness';

describe('system smoke', () => {
  it('runs a 3-prompt batch to completion and downloads every output', async () => {
    const h = await Harness.create();
    const id = await h.start('a red fox\n\nblue whale\n\ngreen tree');
    expect(await h.runUntil(() => h.done(id), 600_000)).toBe(true);
    const b = await h.batch(id);
    expect(b?.status).toBe('completed');
    expect(b?.outcome).toBe('success');
    expect(b?.downloads).toEqual({ total: 3, completed: 3, failed: 0 });
    expect(h.downloads.completedFiles()).toHaveLength(3);
    expect(await h.invariants(id)).toEqual([]);
    const hist = await h.store.getHistory(id);
    expect(hist?.outputs.every(o => o.downloadStatus === 'completed')).toBe(true);
  });
});
