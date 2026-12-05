import path from 'node:path';

export type ScanPhase = 'quick' | 'full';
export interface DirectoryVisit { directory: string; level: number }

export function driveForDirectory(directory: string, paths: typeof path = path): string {
  const root = paths.parse(directory).root;
  // Treat case variants of the same UNC share as one drive.
  return paths.sep === '\\' ? root.toLowerCase() : root;
}

/** Each directory is queued once. A page boundary retains the actual pending work. */
export class DriveQueue {
  readonly drive: string;
  visited = 0;
  readonly preferred: DirectoryVisit[] = [];
  readonly shallow: DirectoryVisit[] = [];
  readonly rest: DirectoryVisit[] = [];

  constructor(drive: string) { this.drive = drive; }

  hasWork(): boolean { return Boolean(this.preferred.length || this.shallow.length || this.rest.length); }

  discardBelow(directory: string): void {
    for (const queue of [this.preferred, this.shallow, this.rest]) {
      let keep = 0;
      for (const visit of queue) {
        const relative = path.relative(directory, visit.directory);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) queue[keep++] = visit;
      }
      queue.length = keep;
    }
  }

  take(phase: ScanPhase, limit: number): DirectoryVisit | undefined {
    if (this.visited >= limit) return undefined;
    const visit = this.preferred.pop() ?? this.shallow.pop() ?? (phase === 'full' ? this.rest.pop() : undefined);
    if (visit) this.visited += 1;
    return visit;
  }
}

/** Offer one directory per drive per round; a full or unavailable volume never blocks its peers. */
export function* scheduledVisits(drives: DriveQueue[], phase: ScanPhase, limit: number) {
  let advanced: boolean;
  do {
    advanced = false;
    for (const drive of drives) {
      const visit = drive.take(phase, limit);
      if (visit) { advanced = true; yield { drive, visit }; }
    }
  } while (advanced);
}
