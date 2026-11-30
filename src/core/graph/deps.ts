/** Dependency graph utilities (queue-engine-spec §4). Pure. */
import type { Job, JobId } from '../types';

/**
 * Cycle detection over `n` nodes where `deps[i]` lists the nodes that `i` depends on.
 * Kahn's algorithm decides acyclicity; one cycle is then extracted deterministically
 * (rotated to start at its smallest node, following dependency direction: i depends on next).
 * Self-edges are ignored here (they are E_SELF_REF, not cycles).
 */
export function findCycle(n: number, deps: readonly (readonly number[])[]): number[] | null {
  const indeg = new Array<number>(n).fill(0);
  const users: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (const d of new Set(deps[i] ?? [])) {
      if (d === i || d < 0 || d >= n) continue;
      indeg[i] = (indeg[i] as number) + 1;
      (users[d] as number[]).push(i);
    }
  }
  const queue: number[] = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) queue.push(i);
  let head = 0;
  const done = new Array<boolean>(n).fill(false);
  while (head < queue.length) {
    const x = queue[head++] as number;
    done[x] = true;
    for (const u of users[x] as number[]) {
      indeg[u] = (indeg[u] as number) - 1;
      if (indeg[u] === 0) queue.push(u);
    }
  }
  if (queue.length === n) return null;

  const remaining = (i: number): boolean => !done[i];
  let start = -1;
  for (let i = 0; i < n; i++) if (remaining(i)) { start = i; break; }
  const path: number[] = [];
  const pos = new Map<number, number>();
  let cur = start;
  for (;;) {
    const at = pos.get(cur);
    if (at !== undefined) {
      const cycle = path.slice(at);
      const minIdx = cycle.indexOf(Math.min(...cycle));
      return [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
    }
    pos.set(cur, path.length);
    path.push(cur);
    const next = (deps[cur] ?? []).filter(d => d !== cur && d >= 0 && d < n && remaining(d)).sort((a, b) => a - b)[0];
    if (next === undefined) return null; // unreachable when Kahn failed
    cur = next;
  }
}

/** Reverse index: for each job, the jobs that depend on it. */
export function buildDependents(jobs: Readonly<Record<JobId, Job>>): Record<JobId, JobId[]> {
  const out: Record<JobId, JobId[]> = {};
  for (const id of Object.keys(jobs) as JobId[]) out[id] = out[id] ?? [];
  for (const job of Object.values(jobs)) {
    for (const d of job.deps) (out[d] ??= []).push(job.id);
  }
  return out;
}

/** Transitive dependents of `id` (excluding `id`), breadth-first, deterministic. */
export function impactSet(dependents: Readonly<Record<JobId, JobId[]>>, id: JobId): JobId[] {
  const seen = new Set<JobId>();
  const order: JobId[] = [];
  const queue: JobId[] = [...(dependents[id] ?? [])];
  while (queue.length) {
    const x = queue.shift() as JobId;
    if (seen.has(x)) continue;
    seen.add(x);
    order.push(x);
    for (const y of dependents[x] ?? []) queue.push(y);
  }
  return order;
}

/** Stable topological order for display only (scheduling never depends on it). Null if cyclic. */
export function topoOrder(jobs: Readonly<Record<JobId, Job>>): JobId[] | null {
  const ids = (Object.keys(jobs) as JobId[]).sort((a, b) => {
    const ja = jobs[a] as Job, jb = jobs[b] as Job;
    return ja.promptIndex - jb.promptIndex || ja.variant - jb.variant || (a < b ? -1 : 1);
  });
  const indeg = new Map<JobId, number>();
  const dependents = buildDependents(jobs);
  for (const id of ids) indeg.set(id, (jobs[id] as Job).deps.length);
  const ready = ids.filter(id => indeg.get(id) === 0);
  const out: JobId[] = [];
  while (ready.length) {
    const x = ready.shift() as JobId;
    out.push(x);
    for (const y of dependents[x] ?? []) {
      const v = (indeg.get(y) as number) - 1;
      indeg.set(y, v);
      if (v === 0) ready.push(y);
    }
    ready.sort((a, b) => ids.indexOf(a) - ids.indexOf(b));
  }
  return out.length === ids.length ? out : null;
}
