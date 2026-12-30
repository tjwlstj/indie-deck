// Keep the desktop API stable while sharing the same scanner with the CLI.
export {
  createSecurityScanner, runSecurityProcess, fingerprintSecurityTarget,
  type SecurityScannerReason, type SecurityScannerStatus, type SecurityTargetFingerprint,
  type SecurityScanResult, type SecurityUpdateResult, type SecurityProcessRequest,
  type SecurityProcessResult, type SecurityScannerOptions,
} from '@indiedeck/core';
