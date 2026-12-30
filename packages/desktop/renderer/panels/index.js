/**
 * The detail column, as data.
 *
 * Adding a section to the launcher is one entry here plus a render function.
 * Each section gets `(panel, ctx, refresh, onInstall, onUninstall)` where
 * `ctx` is whatever `game:detail` returned, and `when` decides whether it
 * appears at all.
 */

import { renderAudit, renderFacts, renderFontRecommendation, renderHeader, renderMods, renderPlans } from './detail.js';
import { renderConfigSection, renderPathReview, hasPathReview } from './config.js';
import { renderMToolIntegration } from './mtool.js';
import { renderOcrPanel } from './ocr.js';
import { hasMToolIntegration } from '../mtool-model.js';
import { renderComparisonHistory } from './maintenance.js';
import { renderGameSecurity } from './security.js';
import { renderDiagnostics } from './diagnostics.js';
import { renderGameGamingActions } from './gaming.js';

export const SECTIONS = [
  { id: 'header', render: renderHeader },
  { id: 'facts', render: renderFacts },
  { id: 'font', render: renderFontRecommendation },
  { id: 'gaming', render: renderGameGamingActions },
  { id: 'security', render: renderGameSecurity },
  { id: 'diagnostics', render: renderDiagnostics },
  { id: 'xunity-paths', render: renderPathReview, when: hasPathReview },
  {
    id: 'config',
    render: renderConfigSection,
    when: (ctx) => ctx.profile.installedTranslators.length > 0 && !ctx.configReadFailed &&
      (!ctx.xunityPaths || ['matched', 'missing'].includes(ctx.xunityPaths.status)),
  },
  { id: 'audit', render: renderAudit, when: (ctx) => ctx.audit.issues.length > 0 },
  { id: 'comparison-history', render: renderComparisonHistory,
    when: (ctx) => Boolean(ctx.comparisonHistory?.record) || ctx.comparisonHistory?.state === 'unavailable' },
  { id: 'mtool', render: renderMToolIntegration, when: hasMToolIntegration },
  { id: 'ocr', render: renderOcrPanel },
  { id: 'plans', render: renderPlans },
  { id: 'mods', render: renderMods },
];
