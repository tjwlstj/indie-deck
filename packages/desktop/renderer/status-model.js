/** Session-only UI state. Keep status text out of settings, logs and IPC. */
export function createStatusMessages() {
  let importantOnly = false, pinned = null, transient = null;
  const history = [];
  const important = tone => tone === 'warn' || tone === 'err';
  return {
    get sensitivity() { return importantOnly ? 'important' : 'all'; },
    get current() { return pinned ?? (importantOnly ? null : transient); },
    get entries() { return importantOnly ? history.filter(item => important(item.tone)) : history.slice(); },
    get hasMessages() { return history.length > 0; },
    setSensitivity(value) { importantOnly = value === 'important'; },
    dismiss() { pinned = null; },
    clear() { history.length = 0; pinned = transient = null; },
    expire(item) { if (item?.tone === 'ok' && item === transient) transient = null; },
    post(text, tone) {
      // Untyped progress, reading and ready notices are never added to history.
      if (!text || (!important(tone) && tone !== 'ok')) {
        transient = text ? { text } : null;
        return;
      }
      const message = text.length > 1000 ? text.slice(0, 999) + '…' : text;
      const previous = history[0];
      const repeated = previous?.text === message && previous.tone === tone;
      const item = { tone, text: message, count: repeated ? previous.count + 1 : 1, time: Date.now() };
      if (repeated) history[0] = item;
      else history.unshift(item);
      if (history.length > 20) history.pop();
      if (important(tone)) { pinned = item; transient = null; }
      else transient = item;
      return item;
    },
  };
}
