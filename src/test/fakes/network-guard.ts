/** Any network use during tests is a failure (acceptance-tests §14): no Flow, no original backend, nothing. */
export class NetworkUsedError extends Error {
  constructor(what: string) {
    super(`Network access is forbidden in tests: ${what}`);
    this.name = 'NetworkUsedError';
  }
}

export function installNetworkGuard(): void {
  const g = globalThis as Record<string, unknown>;
  g.fetch = (...args: unknown[]) => { throw new NetworkUsedError(`fetch(${String(args[0])})`); };
  for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource']) {
    g[name] = class { constructor() { throw new NetworkUsedError(`new ${name}()`); } };
  }
}
