// Runs the correctness suite N times and keeps the full log of every failing run (AD-9 / AT-CI-02).
// usage: npm run test:repeat -- 20        (exit code 1 if any run failed; nothing is retried or hidden)
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

const n = Math.max(1, Number(process.argv[2] ?? 10));
mkdirSync('test-results/failures', { recursive: true });
let failed = 0;
for (let i = 1; i <= n; i++) {
  const r = spawnSync('npx', ['vitest', 'run', '--reporter=default'], { encoding: 'utf8', shell: true });
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  const summary = /Tests\s+.*$/m.exec(out.replace(/\x1b\[[0-9;]*m/g, ''))?.[0] ?? '(no summary)';
  if (r.status !== 0) {
    failed++;
    const file = `test-results/failures/run-${String(i).padStart(3, '0')}.log`;
    writeFileSync(file, out);
    console.log(`run ${i}/${n}: FAILED  ${summary}  → ${file}`);
  } else console.log(`run ${i}/${n}: ok      ${summary}`);
}
console.log(`\n${failed} of ${n} runs failed`);
process.exit(failed ? 1 : 0);
