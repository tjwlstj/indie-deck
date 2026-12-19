/** Renderer-only choices. Paths and install steps remain privileged in main. */
export function fontChoiceKey(gameId, plan) {
  return JSON.stringify([gameId, plan.translatorId, plan.variantId, plan.version]);
}

/** Select one of the two opaque, separately validated plans from main. */
export function selectedFontPlan(plan, includeFont) {
  if (includeFont || !plan.withoutFontPlanId) return plan;
  return {
    ...plan,
    id: plan.withoutFontPlanId,
    fontBundle: undefined,
    installBlockReason: plan.withoutFontInstallBlockReason,
  };
}

/** A matching receipt and INI do not establish a successful runtime load.
 * A different fallback or override is a deliberate user choice by default. */
export function fontPresentation({ fontDiagnostics: d, translatorConfig, fontRecommendation: recommendation }) {
  if (!d || d.engine === 'unsupported') return null;
  if (d.engine !== 'unity') return { readOnly: true, tone: 'info' };
  const failed = ['failed', 'unity6-interop'].includes(d.runtime);
  const unsafe = ['mismatch', 'unsafe'].includes(d.integrity);
  const custom = d.fallback === 'custom' || d.override;
  const system = translatorConfig?.systemFallbacks?.[0];
  const canStage = Boolean(system && !unsafe && !custom && ['unset', 'recommended'].includes(d.fallback));
  const activeSystem = Boolean(system && translatorConfig.config.values.some(v =>
    v.id === 'xunity.fallbackFontTextMeshPro' && v.value === system));
  const reviewExisting = Boolean(recommendation?.alreadyPresent && recommendation.bundle &&
    recommendation.blockReasonKey === 'ui.font.block.managedFont' &&
    d.integrity === 'receipt-match' && d.fallback === 'unset' && !custom && !failed &&
    translatorConfig?.fontBundles?.includes(recommendation.bundle.file));
  return {
    failed, unsafe, custom, canStage, activeSystem, reviewExisting,
    allowInstall: !custom && !unsafe && !failed,
    tone: failed || unsafe ? 'warn' : d.runtime === 'loaded' && !d.override ? 'ok' : 'info',
  };
}
