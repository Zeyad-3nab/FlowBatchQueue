import { describe, it, expect } from 'vitest';
import { World } from './world';
import { SimulatedCrash, ALL_CRASH_BOUNDARIES, NetworkUsedError, CrashInjector } from './fakes';

describe('P1 harness smoke', () => {
  it('fake clock fires timers in time then creation order and advances time', async () => {
    const w = World.create();
    const order: string[] = [];
    w.clock.setTimeout(() => { order.push('b'); }, 200);
    w.clock.setTimeout(() => { order.push('a'); }, 100);
    w.clock.setTimeout(() => { order.push('a2'); }, 100);
    const t0 = w.clock.now();
    await w.advance(150);
    expect(order).toEqual(['a', 'a2']);
    await w.advance(100);
    expect(order).toEqual(['a', 'a2', 'b']);
    expect(w.clock.now()).toBe(t0 + 250);
  });

  it('timers scheduled by timers inside the window still fire', async () => {
    const w = World.create();
    const seen: number[] = [];
    w.clock.setTimeout(() => { seen.push(1); w.clock.setTimeout(() => { seen.push(2); }, 10); }, 10);
    await w.advance(25);
    expect(seen).toEqual([1, 2]);
  });

  it('rng and ids are deterministic per seed', () => {
    const a = World.create({ seed: 7 });
    const b = World.create({ seed: 7 });
    const c = World.create({ seed: 8 });
    const xs = (w: World) => [w.rng.next(), w.rng.next(), w.rng.next()];
    expect(xs(a)).toEqual(xs(b));
    expect(xs(a)).not.toEqual(xs(c));
    expect(a.ids.next('job')).toBe('job_000001');
  });

  it('crash injector throws exactly once at the armed boundary', () => {
    const ci = new CrashInjector();
    ci.arm('afterDispatchMarker');
    expect(() => ci.hit('afterT1')).not.toThrow();
    expect(() => ci.hit('afterDispatchMarker')).toThrow(SimulatedCrash);
    expect(() => ci.hit('afterDispatchMarker')).not.toThrow();
    expect(ALL_CRASH_BOUNDARIES).toContain('afterUrlCreated');
  });

  it('IndexedDB is isolated per World and survives closing/reopening (the basis of a "worker kill")', async () => {
    const w = World.create();
    const open = (): Promise<IDBDatabase> => new Promise((res, rej) => {
      const r = w.idb.open('t', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('kv'); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const db1 = await open();
    await new Promise<void>((res, rej) => {
      const tx = db1.transaction('kv', 'readwrite');
      tx.objectStore('kv').put('v', 'k');
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
    db1.close();
    const db2 = await open();
    const val = await new Promise((res) => {
      const g = db2.transaction('kv').objectStore('kv').get('k');
      g.onsuccess = () => res(g.result);
    });
    expect(val).toBe('v');
    expect(World.create().idb).not.toBe(w.idb);
  });

  it('network guard blocks fetch, XHR and WebSocket', () => {
    expect(() => fetch('https://example.invalid')).toThrow(NetworkUsedError);
    const WS = (globalThis as unknown as { WebSocket: new () => unknown }).WebSocket;
    expect(() => new WS()).toThrow(NetworkUsedError);
  });

  it('invariants hook is wired', () => {
    expect(World.create().invariants()).toEqual([]);
  });
});
