// Shared by the standalone P0 command and the integrated offline verifier.
export const excludedIpa = 'official IPA 5.6.1 payload installs once, hashes each path and uninstalls without disturbing other plugins';
export const skipIpa = '--test-skip-pattern=^' + excludedIpa.replaceAll('.', '\\.') + '$';
export const groups = {
  settings: [
    'xunity-paths', 'config', 'config-renderer', 'config-write-reviews', 'deepl-game',
    'translation-config-comparison', 'translation-config-history', 'translation-files',
    'xunity-config-save', 'xunity-config-selection', 'xunity-recovery', 'xunity-recovery-approval',
  ],
  installation: [
    'detect', 'ipa-layout', 'xunity-install-targets', 'xunity-564', 'apply-progress',
    'transaction', 'translator-maintenance', 'translator-recovery', 'regressions',
    'desktop-receipts', 'desktop-security', 'desktop-operations', 'operation-progress-ui', 'maintenance-archive-renderer',
  ],
  fonts: ['desktop-font-guard', 'font-diagnostics', 'font-health', 'fonts', 'system-font-fallback'],
  library: ['library-metadata-ui', 'library-preferences'],
};
