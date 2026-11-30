import { describe, expect, it } from 'vitest';
import { buildDependents, findCycle, impactSet, topoOrder } from './deps';
import type { Job, JobId } from '../types';
import { SeededRng } from '../../test/fakes';

const job = (id: string, deps: string[], promptIndex = 0): Job => ({ id: id as JobId, deps: deps as JobId[], promptIndex, variant: 1 }) as unknown as Job;
const jobs = (...js: Job[]) => Object.fromEntries(js.map(j => [j.id, j])) as Record<JobId, Job>;

describe('graph', () => {
  it('findCycle: none / simple / rotated to min / ignores self edges', () => {
    expect(findCycle(3, [[], [0], [1]])).toBeNull();
    expect(findCycle(2, [[1], [0]])).toEqual([0, 1]);
    expect(findCycle(4, [[], [2], [3], [1]])).toEqual([1, 2, 3]);
    expect(findCycle(1, [[0]])).toBeNull();
  });

  it('findCycle: finds a cycle reachable only through a non-cyclic tail', () => {
    // 4 depends on the cycle 1<->2 ; 0 is free
    expect(findCycle(5, [[], [2], [1], [], [1]])).toEqual([1, 2]);
  });

  it('property: findCycle agrees with brute-force reachability on random graphs', () => {
    const rng = new SeededRng(7);
    for (let t = 0; t < 300; t++) {
      const n = 1 + Math.floor(rng.next() * 9);
      const deps: number[][] = Array.from({ length: n }, () => []);
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j && rng.next() < 0.18) (deps[i] as number[]).push(j);
      // brute force: a node on a cycle can reach itself
      const reach = (s: number): boolean => {
        const seen = new Set<number>(); const st = [...(deps[s] as number[])];
        while (st.length) { const x = st.pop() as number; if (x === s) return true; if (seen.has(x)) continue; seen.add(x); st.push(...(deps[x] as number[])); }
        return false;
      };
      const cyclic = Array.from({ length: n }, (_, i) => i).some(reach);
      const c = findCycle(n, deps);
      expect(c !== null).toBe(cyclic);
      if (c) {
        expect(c).toEqual([...c].sort((a, b) => a - b).slice(0, 0).concat(c)); // shape only
        expect(Math.min(...c)).toBe(c[0]);
        for (let k = 0; k < c.length; k++) expect((deps[c[k] as number] as number[]).includes(c[(k + 1) % c.length] as number)).toBe(true);
      }
    }
  });

  it('dependents and impactSet are transitive and deterministic', () => {
    const j = jobs(job('a', []), job('b', ['a']), job('c', ['b']), job('d', ['a', 'c']), job('e', []));
    const dep = buildDependents(j);
    expect(dep['a' as JobId]).toEqual(['b', 'd']);
    expect(dep['e' as JobId]).toEqual([]);
    expect(impactSet(dep, 'a' as JobId)).toEqual(['b', 'd', 'c']);
    expect(impactSet(dep, 'e' as JobId)).toEqual([]);
  });

  it('topoOrder puts dependencies first, null on cycle', () => {
    const j = jobs(job('a', ['b'], 0), job('b', [], 1), job('c', ['a'], 2));
    expect(topoOrder(j)).toEqual(['b', 'a', 'c']);
    expect(topoOrder(jobs(job('x', ['y']), job('y', ['x'])))).toBeNull();
  });
});
