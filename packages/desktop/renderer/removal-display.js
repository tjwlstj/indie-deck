import { t } from './i18n.js';

const quote = value => JSON.stringify(value).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
  ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));

export function removalStoppedTitle(outcome) {
  const stop = outcome.removalStop;
  const title = stop && stop.item.kind !== 'mod' ? t('ui.operation.removalBatch.stopped') : t('ui.operation.modRemovalStopped');
  return stop ? title + ' · ' + t('ui.operation.removalBatch.' + stop.phase) : title;
}

// The card and the copyable operation log must describe the same approvals.
// Keep the receipt ID exact in IPC and escape any layout controls for display.
export function removalBatchLines(outcome) {
  const stop = outcome?.removalStop;
  if (!stop) return {};
  const key = 'ui.operation.removalBatch.';
  const item = entry => entry.kind + ' ' + quote(entry.componentId);
  const list = names => names.length ? ' — ' + names.join(', ') : '';
  const completed = outcome.result.slice(0, stop.completed).map(row => quote(row.receipt));
  return {
    blocked: t(key + 'blocked') + ' — ' + item(stop.item),
    completed: t(key + 'completed', { count: stop.completed }) + list(completed),
    untouched: t(key + 'untouched', { count: stop.untouched.length }) + list(stop.untouched.map(item)),
  };
}

// Only the interrupted receipt belongs here. Prior completed components
// are already counted above. The card shows a few paths per category and
// the operation log lists every path from those same categories.
export function retainedFileReview(outcome) {
  const stop = outcome?.removalStop;
  if (!stop || stop.item.kind === 'mod') return;
  const row = outcome.result?.[stop.completed];
  if (!row?.receiptRetained || row.receipt !== stop.item.componentId) return;
  const key = 'ui.operation.removalBatch.';
  const backup = file => /^\.indiedeck[\\/]backups[\\/]/i.test(file);
  const files = {
    removed: row.removed, restored: row.restored, keptModified: row.keptModified,
    missing: row.missing.filter(file => !backup(file)), missingBackup: row.missing.filter(backup),
    preservedBackups: row.preservedBackups ?? [],
  };
  const groups = [];
  let more = 0;
  for (const [name, paths] of Object.entries(files)) {
    if (!paths.length) continue;
    const label = t(key + 'files.' + name, { count: paths.length });
    const preview = paths.slice(0, 3).map(file => quote(file).slice(1, -1));
    groups.push({ name, label, preview, paths });
    more += paths.length - preview.length;
  }
  if (!groups.length) return;
  return {
    groups,
    partial: row.removed.length || row.restored.length ? t(key + 'partial') : '',
    overflow: more ? t(key + 'more', { count: more }) : '',
  };
}

export function appendRetainedFileLog(lines, outcome) {
  const review = retainedFileReview(outcome);
  if (!review) return;
  if (review.partial) lines.push(review.partial);
  for (const { label, paths } of review.groups) {
    lines.push(label);
    for (const file of paths) lines.push('  ' + quote(file));
  }
}
