import { readGameRecord, saveGameRecord } from '../util/game-record.ts';
export { digest, GameRecordError as MemoryError } from '../util/game-record.ts';

export interface StoredMemory {
  version: 1;
  game: string;
  generation: string;
  terms: Array<{ pair: string; source: string; translation: string }>;
  entries: Array<{ pair: string; scope: string; key: string; translation: string }>;
}

export function readMemory(home: string, game: string, beforeWrite = false) {
  return readGameRecord('translation-memory', home, game, beforeWrite);
}

export function saveMemory(home: string, body: StoredMemory, expected: string) {
  return saveGameRecord('translation-memory', home, body, expected);
}
