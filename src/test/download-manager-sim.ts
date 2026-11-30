/**
 * Test-side stand-in for the P4 Download Manager's uniqueness step (AD-6). It does exactly what the specification asks of the
 * manager when it creates task rows: walk the tasks in creation order and give each the final unique `filename` using the pure
 * helper `assignUniqueFilename`, over every task of the batch in ANY status. No Chrome, no storage.
 */
import { assignUniqueFilename, filenameKey } from '../core/naming/naming';
import type { DownloadTask } from '../core/types';

export function simulateDownloadManager(tasks: readonly DownloadTask[], existing: readonly Pick<DownloadTask, 'filename'>[] = []): DownloadTask[] {
  const taken = new Set<string>(existing.map(t => filenameKey(t.filename)));
  return tasks.map(t => {
    const filename = assignUniqueFilename(t.requestedFilename, taken);
    taken.add(filenameKey(filename));
    return { ...t, filename };
  });
}
