import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import {
  addRoot,
  applyPlan,
  auditGame,
  auditLibrary,
  inspectXUnityPaths,
  isXUnityEditSetting,
  xunityEditChoices,
  xunityLayouts,
  planXUnityRecovery,
  resolveXUnityRecovery,
  compareXUnityPaths,
  compareVersions,
  summariseAudit,
  readGameConfig,
  planConfigChanges,
  redactConfigPlan,
  writeGameConfig,
  type ConfigSchema,
  createLogger,
  createSecurityScanner,
  defaultCacheDir,
  defaultDataDir,
  detectGame,
  findGames,
  installModFromFile,
  latestReleaseTag,
  libraryStats,
  isNativeLoader,
  localiseProfile,
  listMods,
  loadConfig,
  loadLibrary,
  loadRegistry,
  modHosts,
  readReceiptEvidence,
  readReceipts,
  prepareRemovalBatch,
  type RemovalBatchResult,
  type RemovalItem,
  type RemovalStop,
  reviewModRemovalState,
  reviewModInstallations,
  resolveModInstallation,
  prepareModRemovalPreview,
  type ModRemovalPreview,
  refreshLibrary,
  removeRoot,
  resolveGameArg,
  resolvePlans,
  summarisePlans,
  validateRegistry,
  type GameProfile,
  type Registry,
  type ResolveOptions,
  type TranslatorPlan,
} from '@indiedeck/core';
import { t } from '@indiedeck/core';
import { CSI } from './ansi.ts';
import { freshProfile, localModRoot } from './mod-profiles.ts';
import { pendingFailure, pendingInfo, writeBlock } from './pending.ts';
import { quoted, validPipeFlags } from './json-pipe.ts';
import { bullet, c, engineBadge, formatBytes, heading, severityTone, table } from './ui.ts';

const CLEAR_LINE = `${CSI}K`;

export interface Flags {
  [key: string]: string | boolean | (string | boolean)[] | undefined;
}

export interface Ctx {
  reg: Registry;
  args: string[];
  flags: Flags;
  json: boolean;
}

const str = (flags: Flags, key: string): string | undefined => (typeof flags[key] === 'string' ? (flags[key] as string) : undefined);
const bool = (flags: Flags, key: string): boolean => flags[key] === true;

function out(ctx: Pick<Ctx, 'json'>, data: unknown, render: () => void): void {
  if (ctx.json) console.log(JSON.stringify(data, null, 2));
  else render();
}

async function resolveOptions(ctx: Ctx): Promise<ResolveOptions> {
  const config = await loadConfig();
  const options: ResolveOptions = {
    targetLanguage: str(ctx.flags, 'lang') ?? config.defaults.targetLanguage,
    sourceLanguage: str(ctx.flags, 'from') ?? config.defaults.sourceLanguage,
    endpoint: str(ctx.flags, 'endpoint') ?? config.defaults.endpoint,
    allowPrerelease: !bool(ctx.flags, 'stable-only'),
    includeNonViable: bool(ctx.flags, 'all'),
  };
  const translator = str(ctx.flags, 'translator');
  const variant = str(ctx.flags, 'variant');
  const version = str(ctx.flags, 'version');
  if (translator) options.translatorId = translator;
  if (variant) options.variantId = variant;
  if (version) options.version = version;
  return options;
}

/* -------------------------------------------------------------------- scan */

export async function cmdScan(ctx: Ctx): Promise<number> {
  const config = await loadConfig();
  const roots = ctx.args.length > 0 ? ctx.args : config.roots;
  if (roots.length === 0) {
    console.error(
      `${c.red(t('cli.msg.noRoots', undefined, 'No roots to scan.'))} ${t('cli.msg.passPath', undefined, 'Pass a path, or register one with `indiedeck root add <path>`.')}`,
    );
    return 2;
  }

  const depth = Number(str(ctx.flags, 'depth') ?? config.scanDepth);
  let seen = 0;
  const started = Date.now();

  const index = await refreshLibrary(ctx.reg, {
    roots,
    depth,
    deep: bool(ctx.flags, 'deep'),
    measureSize: bool(ctx.flags, 'size'),
    merge: bool(ctx.flags, 'merge'),
    onProgress: (current) => {
      seen += 1;
      if (!ctx.json && process.stderr.isTTY && seen % 10 === 0) {
        process.stderr.write(`\r${c.dim(`scanning ${seen} folders… ${path.basename(current).slice(0, 40)}`)}${CLEAR_LINE}`);
      }
    },
  });
  if (!ctx.json && process.stderr.isTTY) process.stderr.write(`\r${CLEAR_LINE}`);

  out(ctx, index, () => {
    const stats = libraryStats(index);
    console.log(
      c.green(
        t(
          'cli.msg.scanned',
          {
            roots: roots.length,
            seconds: ((Date.now() - started) / 1000).toFixed(1),
            count: stats.total,
            path: path.join(defaultDataDir(), 'library.json'),
          },
          'Scanned {roots} root(s) in {seconds}s - {count} games found, saved to {path}',
        ),
      ),
    );
    console.log(heading(t('cli.heading.byEngine', undefined, 'By engine')));
    console.log(
      table(
        stats.byEngine.map((e) => ({ engine: engineBadge(e.engineId), name: e.engineName, count: String(e.count) })),
        [
          { header: t('cli.column.id', undefined, 'ID'), key: 'engine', max: 18 },
          { header: t('cli.column.engine', undefined, 'ENGINE'), key: 'name', max: 28 },
          { header: t('cli.column.games', undefined, 'GAMES'), key: 'count', align: 'right' },
        ],
      ),
    );
    console.log(
      `\n  ${c.dim(t('cli.msg.scanSummary', { translated: stats.withTranslator, loaders: stats.withLoader }, 'translator installed: {translated}  mod loader installed: {loaders}'))}` +
        (stats.byBackend['il2cpp'] || stats.byBackend['mono']
          ? `  ${c.dim(t('cli.msg.unityBackends', { mono: stats.byBackend['mono'] ?? 0, il2cpp: stats.byBackend['il2cpp'] ?? 0 }, 'unity mono/il2cpp: {mono}/{il2cpp}'))}`
          : ''),
    );
  });
  return 0;
}

/* -------------------------------------------------------------------- list */

export async function cmdList(ctx: Ctx): Promise<number> {
  const saved = await loadLibrary();
  const index = { ...saved, games: saved.games.map((g) => localiseProfile(ctx.reg, g)) };
  if (index.games.length === 0) {
    console.error(
      `${c.yellow(t('cli.msg.emptyLibrary', undefined, 'Library is empty.'))} ${t('cli.msg.runScanFirst', undefined, 'Run `indiedeck scan <path>` first.')}`,
    );
    return 2;
  }

  let games = index.games;
  const engine = str(ctx.flags, 'engine');
  const backend = str(ctx.flags, 'backend');
  const query = ctx.args[0];
  if (engine) games = games.filter((g) => g.engineId === engine || g.engineName.toLowerCase().includes(engine.toLowerCase()));
  if (backend) games = games.filter((g) => g.unity?.backend === backend);
  if (bool(ctx.flags, 'untranslated')) games = games.filter((g) => g.installedTranslators.length === 0);
  if (bool(ctx.flags, 'translated')) games = games.filter((g) => g.installedTranslators.length > 0);
  if (query) games = findGames({ ...index, games }, query);

  out(ctx, games, () => {
    console.log(
      table(
        games.map((g) => ({
          name: g.title && g.title !== g.name ? `${g.name} ${c.dim(`(${g.title})`)}` : g.name,
          engine: engineBadge(g.engineId),
          detail: [g.unity?.backend !== undefined && g.unity.backend !== 'unknown' ? g.unity.backend : '', g.unity?.version ?? g.engineVersion ?? '']
            .filter(Boolean)
            .join(' '),
          arch: g.arch === 'unknown' ? '' : g.arch,
          loader: g.installedLoaders
            .map((l) => l.loaderId)
            .filter((l) => !isNativeLoader(ctx.reg, l))
            .join(', '),
          translator: g.installedTranslators
            .map((t) => `${t.translatorId.replace('xunity-autotranslator', 'XUAT')}${t.version ? `@${t.version}` : ''}`)
            .join(', '),
        })),
        [
          { header: t('cli.column.game', undefined, 'GAME'), key: 'name', max: 44 },
          { header: t('cli.column.engine', undefined, 'ENGINE'), key: 'engine', max: 16 },
          { header: t('cli.column.runtime', undefined, 'RUNTIME'), key: 'detail', max: 20 },
          { header: t('cli.column.arch', undefined, 'ARCH'), key: 'arch', max: 6 },
          { header: t('cli.column.loader', undefined, 'LOADER'), key: 'loader', max: 18 },
          { header: t('cli.column.translator', undefined, 'TRANSLATOR'), key: 'translator', max: 26 },
        ],
      ),
    );
    console.log(c.dim(`\n  ${t('cli.msg.shownOfTotal', { shown: games.length, total: index.games.length }, '{shown} of {total} games')}`));
  });
  return 0;
}

/* -------------------------------------------------------------------- info */

export async function cmdInfo(ctx: Ctx): Promise<number> {
  const target = ctx.args[0];
  if (!target) {
    console.error('usage: indiedeck info <game|path>');
    return 2;
  }
  const profile = await resolveGameArg(ctx.reg, target, { deep: true });
  const receipts = await readReceipts(profile.path);
  const hosts = modHosts(ctx.reg, profile);

  out(ctx, { profile, receipts, modHosts: hosts.map((h) => ({ loader: h.loader.id, dir: h.dir })) }, () => {
    console.log(heading(profile.title ? `${profile.name}  ${c.dim(profile.title)}` : profile.name));
    console.log(c.dim(`  ${profile.path}`));
    console.log();
    console.log(bullet(`Engine     ${c.bold(profile.engineName)} ${c.dim(`(${profile.engineId}, confidence ${profile.confidence}%)`)}`));
    if (profile.unity) {
      console.log(
        bullet(
          `Unity      ${profile.unity.version ?? 'unknown version'} ${c.dim(`via ${profile.unity.versionSource ?? 'n/a'}`)} - backend ${c.bold(profile.unity.backend)}`,
        ),
      );
      const traits = [
        profile.unity.usesTextMeshPro === undefined ? '' : `TextMeshPro: ${profile.unity.usesTextMeshPro ? 'yes' : 'no'}`,
        profile.unity.usesNewInputSystem === undefined ? '' : `new Input System: ${profile.unity.usesNewInputSystem ? 'yes' : 'no'}`,
      ].filter(Boolean);
      if (traits.length > 0) console.log(bullet(`           ${c.dim(traits.join('  |  '))}`));
    } else if (profile.engineVersion) {
      console.log(bullet(`Version    ${profile.engineVersion}`));
    }
    console.log(bullet(`Executable ${profile.executable ?? c.dim('none found')} ${c.dim(`[${profile.arch}]`)}`));
    if (profile.sizeBytes) console.log(bullet(`Size       ${formatBytes(profile.sizeBytes)}`));

    console.log(heading(t('cli.heading.installed', undefined, 'Installed')));
    if (profile.installedLoaders.length === 0) console.log(bullet(t('cli.msg.noLoader', undefined, 'no mod loader'), 'info'));
    for (const l of profile.installedLoaders) {
      console.log(bullet(`loader      ${c.bold(l.loaderId)}${l.version ? ` ${l.version}` : ''} ${c.dim(l.markers[0] ?? '')}`, 'ok'));
    }
    for (const t of profile.installedTranslators) {
      console.log(
        bullet(
          `translator  ${c.bold(t.translatorId)}${t.version ? ` ${t.version}` : ''}${t.variantId ? c.dim(` (${t.variantId})`) : ''}${t.configPath ? c.dim(` cfg:${t.configPath}`) : ''}`,
          'ok',
        ),
      );
    }
    for (const f of profile.installedFontBundles) console.log(bullet(`font        ${f}`, 'ok'));
    if (profile.installedFontBundles.length > 1) {
      console.log(
        bullet(
          c.yellow(
            t(
              'cli.msg.severalFonts',
              undefined,
              'several TMP font bundles are present - only the one matching this Unity line will render',
            ),
          ),
          'warn',
        ),
      );
    }

    if (hosts.length > 0) {
      console.log(heading(t('cli.heading.modHosts', undefined, 'Mod hosts')));
      for (const h of hosts) console.log(bullet(`${h.loader.name} ${c.dim(`-> ${h.dir}`)}`));
    }
    if (receipts.length > 0) {
      console.log(heading(t('cli.heading.receipts', undefined, 'IndieDeck receipts')));
      for (const r of receipts) console.log(bullet(`${r.kind} ${r.componentId} ${r.version} ${c.dim(`${r.entries.length} files, ${r.installedAt.slice(0, 10)}`)}`));
    }
    for (const note of profile.notes) console.log(bullet(c.dim(note), 'info'));
  });
  return 0;
}

/* -------------------------------------------------------------------- plan */

function renderPlan(plan: TranslatorPlan, index: number): void {
  const status = plan.viable ? c.green('OK   ') : c.red('BLOCK');
  const loader = plan.loader
    ? `${plan.loader.name} ${plan.loader.version}${plan.loader.alreadyInstalled ? c.green(' [installed]') : ''}${plan.loader.channel !== 'stable' ? c.yellow(` [${plan.loader.channel}]`) : ''}`
    : c.dim('no loader needed');
  console.log(
    `\n ${status} ${c.dim(`#${index + 1}`)} ${c.bold(plan.translatorName)} ${c.bold(plan.version)} ${c.dim(`(${plan.variantName})`)}  score ${plan.score}`,
  );
  console.log(`        loader: ${loader}`);
  if (plan.fontBundle) {
    console.log(`        font:   ${plan.fontBundle.file} ${c.dim(`(${plan.fontBundle.confidence})`)}`);
  }
  for (const f of plan.findings) {
    console.log(`        ${bullet(`${c.dim(`[${f.confidence}]`)} ${f.message}`, severityTone(f.severity)).trim()}`);
  }
}

function reportBlock(ctx: Pick<Ctx, 'json'>, blocked: ReturnType<typeof pendingInfo>): number {
  out(ctx, blocked, () => console.error(c.red(blocked.error)));
  return 1;
}

export async function cmdPlan(ctx: Ctx): Promise<number> {
  const target = ctx.args[0];
  if (!target) {
    console.error('usage: indiedeck plan <game|path> [--lang ko] [--from ja] [--endpoint DeepLTranslate] [--all]');
    return 2;
  }
  const profile = await resolveGameArg(ctx.reg, target, { deep: true });
  const options = await resolveOptions(ctx);
  const all = resolvePlans(ctx.reg, profile, options);
  const plans = bool(ctx.flags, 'all') ? all : summarisePlans(all).filter((p) => p.viable);

  const blocked = await writeBlock(profile.path);
  out(ctx, { profile, options, plans, ...(blocked && { installBlock: blocked }) }, () => {
    console.log(heading(`${profile.name}  ${c.dim(`${profile.engineName}${profile.unity ? ` / ${profile.unity.backend} ${profile.unity.version ?? ''}` : ''} ${profile.arch}`)}`));
    console.log(c.dim(`  target ${options.targetLanguage} <- ${options.sourceLanguage} via ${options.endpoint}`));
    if (blocked) console.log(bullet(blocked.error, 'warn'));
    if (plans.length === 0) {
      console.log(
        bullet(
          t('cli.msg.noViablePlan', undefined, 'No viable translator for this game. Try --all to see why each option was rejected.'),
          'warn',
        ),
      );
      return;
    }
    plans.slice(0, Number(str(ctx.flags, 'limit') ?? 8)).forEach(renderPlan);
    const best = plans.find((p) => p.viable);
    if (best && !blocked) {
      console.log(
        `\n  ${c.dim(t('cli.msg.installWith', undefined, 'install it with:'))} indiedeck install ${JSON.stringify(profile.name)} --translator ${best.translatorId} --variant ${best.variantId} --version ${best.version}`,
      );
    }
  });
  return 0;
}

/* ----------------------------------------------------------------- install */

export async function cmdInstall(ctx: Ctx): Promise<number> {
  const target = ctx.args[0];
  // Never let a mistyped preview or a repeated selector fall back to a
  // real install of the automatically chosen translator.
  const valid = Object.entries(ctx.flags).every(([key, value]) => {
    if (['translator', 'variant', 'version', 'lang', 'from', 'endpoint', 'locale'].includes(key)) {
      return typeof value === 'string' && value.trim() !== '';
    }
    return ['dry-run', 'yes', 'allow-run', 'stable-only', 'all', 'json', 'color', 'no-color', 'trace'].includes(key) && value === true;
  });
  if (!target?.trim() || ctx.args.length !== 1 || !valid || (ctx.flags.color && ctx.flags['no-color'])) {
    const error = t('cli.msg.installUsage');
    out({ json: Object.hasOwn(ctx.flags, 'json') }, { error }, () => console.error(error));
    return 2;
  }
  const profile = await resolveGameArg(ctx.reg, target, { deep: true });
  const blocked = await writeBlock(profile.path);
  if (blocked) return reportBlock(ctx, blocked);
  const options = await resolveOptions(ctx);
  const plans = summarisePlans(resolvePlans(ctx.reg, profile, options));
  const plan = plans.find((p) => p.viable);

  if (!plan) {
    const error = t('cli.msg.noViablePlan');
    out(ctx, { error }, () => console.error(c.red(error)));
    return 1;
  }

  const dryRun = bool(ctx.flags, 'dry-run');
  if (!dryRun && plan.translatorId === 'xunity-autotranslator') {
    // --yes can acknowledge warnings, never replace a prior restore baseline.
    const evidence = readReceiptEvidence(profile.path);
    if (evidence.issues.length || evidence.records.some((item) =>
      (item.kind === 'translator' && item.componentId === plan.translatorId) ||
      (item.kind === 'loader' && item.componentId === plan.loader?.loaderId && !plan.loader?.alreadyInstalled)) ||
      profile.installedTranslators.some((item) => item.translatorId === plan.translatorId)) {
      const error = t('core.plan.xunity-review', undefined, 'Review existing XUnity files and install records in Unity translator management first.');
      if (ctx.json) console.log(JSON.stringify({ error, code: 'xunity-review' }));
      else console.error(c.red(error));
      return 1;
    }
  }
  const blocking = plan.findings.filter((f) => f.severity === 'warn');
  if (!ctx.json) {
    renderPlan(plan, 0);
    console.log();
    if (blocking.length > 0 && !bool(ctx.flags, 'yes') && !dryRun) {
      console.log(
        bullet(
          c.yellow(
            t(
              'cli.msg.warningsPresent',
              { count: blocking.length },
              '{count} warning(s) above. Re-run with --yes to proceed, or --dry-run to preview.',
            ),
          ),
          'warn',
        ),
      );
      return 1;
    }
  }

  const result = await applyPlan(plan, {
    dryRun,
    allowRun: bool(ctx.flags, 'allow-run'),
    logger: createLogger(ctx.json ? 'silent' : 'info', c.dim('  |')),
  });

  out(ctx, { plan, result }, () => {
    console.log(heading(dryRun ? t('cli.heading.dryRun', undefined, 'Dry run') : t('cli.heading.installed', undefined, 'Installed')));
    for (const step of result.performed) {
      const tone = step.status === 'done' ? 'ok' : step.status === 'pending-user' ? 'warn' : 'info';
      console.log(bullet(`${step.step.description} ${c.dim(step.detail ? `- ${step.detail}` : `- ${step.status}`)}`, tone));
    }
    if (result.pendingUserActions.length > 0) {
      console.log(heading(t('cli.heading.stillNeedsYou', undefined, 'Still needs you')));
      for (const action of result.pendingUserActions) console.log(bullet(action, 'warn'));
    }
    if (!dryRun) {
      console.log(
        `\n  ${c.green(t('cli.msg.filesWritten', { count: result.filesWritten.length }, '{count} files written'))}, ${t('cli.msg.receipts', { list: result.receipts.map((r) => `${r.kind}/${r.componentId}`).join(', ') || t('cli.msg.none', undefined, 'none') }, 'receipts: {list}')}`,
      );
    }
  });
  return 0;
}

/* --------------------------------------------------------------- uninstall */

function removalReason({ reason, item }: RemovalStop): string {
  if (reason === 'pending') return t('ui.mods.removalPending');
  if (reason === 'rolled-back' || reason === 'recovery') {
    if (item.kind !== 'mod') return t('ui.operation.removalBatch.reason.failed');
    return t(reason === 'rolled-back' ? 'ui.operation.modRemovalRolledBack' : 'ui.operation.modRecoveryRequired');
  }
  return t('ui.operation.removalBatch.reason.' + reason);
}

function printRetainedFiles(row: RemovalBatchResult['results'][number], stop: RemovalStop) {
  if (stop.item.kind === 'mod' || !row?.receiptRetained || row.receipt !== stop.item.componentId) return;
  const key = 'ui.operation.removalBatch.';
  if (row.removed.length || row.restored.length) console.log('  ' + t(key + 'partial'));
  const backup = (file: string) => /^\.indiedeck[\\/]backups[\\/]/i.test(file);
  const groups = {
    removed: row.removed, restored: row.restored, keptModified: row.keptModified,
    missing: row.missing.filter(file => !backup(file)), missingBackup: row.missing.filter(backup),
    preservedBackups: row.preservedBackups ?? [],
  };
  let more = 0;
  for (const [name, paths] of Object.entries(groups)) {
    if (!paths.length) continue;
    console.log('    ' + t(key + 'files.' + name, { count: paths.length }));
    for (const file of paths.slice(0, 3)) console.log('      ' + quoted(file));
    more += Math.max(0, paths.length - 3);
  }
  if (more) console.log('  ' + t(key + 'moreCli', { count: more }));
}

export async function cmdUninstall(ctx: Ctx): Promise<number> {
  const [target, component] = ctx.args;
  // Never interpret a malformed preview or component selector as a full removal.
  const valid = Object.entries(ctx.flags).every(([key, value]) => key === 'locale'
    ? typeof value === 'string' && value.trim()
    : ['dry-run', 'json', 'color', 'no-color', 'trace'].includes(key) && value === true);
  if (!target?.trim() || ctx.args.length > 2 || (component !== undefined && !component.trim()) || !valid) {
    const error = t('cli.msg.uninstallUsage');
    out(ctx, { error }, () => console.error(error));
    return 2;
  }

  const profile = await resolveGameArg(ctx.reg, target).catch((cause: unknown) => {
    const error = cause instanceof Error ? cause.message : t('cli.msg.uninstallUsage');
    // Ambiguous game lookups include the query and matching library names.
    out(ctx, { error }, () => console.error(quoted(error).slice(1, -1)));
    return undefined;
  });
  if (!profile) return 1;
  const batch = await prepareRemovalBatch(profile.path, profile.executable ? [profile.executable] : [], { component })
    .catch(() => undefined);
  if (!batch || !batch.available.length || !batch.selected.length) {
    const error = !batch ? t('ui.operation.receiptBlocked')
      : !batch.available.length ? t('cli.msg.noReceipts', { name: quoted(profile.name) }) + ' ' + t('cli.msg.onlyIndieDeck')
      : t('cli.msg.componentMissing', { name: quoted(component ?? ''), available: batch.available.map(item => quoted(item.componentId)).join(', ') });
    out(ctx, { error }, () => console.error(c.yellow(error)));
    return 1;
  }

  const dryRun = bool(ctx.flags, 'dry-run');
  const { results, stop } = await batch.run({ dryRun });
  const error = stop ? removalReason(stop) : '';
  // Preserve the original single-mod array and named errors. Ordinary
  // components must include their stop even when only one was selected.
  let output: unknown = results;
  if (stop) {
    if (batch.selected.length > 1 || stop.item.kind !== 'mod') output = { error, results, stop };
    else if (stop.reason === 'pending') output = { error, modRemovalPending: true, results };
    else if (stop.reason === 'rolled-back') output = { error, modRemovalRolledBack: true, results };
    else if (!results.some(row => row.receiptRetained)) output = { error, results, stop };
  }

  out(ctx, output, () => {
    if (stop) {
      const key = 'ui.operation.removalBatch.';
      const item = (entry: RemovalItem) => entry.kind + ' ' + quoted(entry.componentId);
      const list = (names: string[]) => names.length ? ' — ' + names.join(', ') : '';
      const completed = results.slice(0, stop.completed).map(row => quoted(row.receipt));
      const title = t(stop.item.kind === 'mod' ? 'ui.operation.modRemovalStopped' : key + 'stopped');
      console.log(bullet(title + ' · ' + t(key + stop.phase), 'warn'));
      console.log('  ' + t(key + 'completed', { count: stop.completed }) + list(completed));
      console.log('  ' + t(key + 'blocked') + ' — ' + item(stop.item));
      console.log('  ' + t(key + 'untouched', { count: stop.untouched.length }) + list(stop.untouched.map(item)));
      console.log('  ' + error + (stop.completed ? ' ' + t('ui.operation.modRemovalPrior') : ''));
      const held = results[stop.completed];
      if (held) printRetainedFiles(held, stop);
    }
    for (const r of results) {
      if (r.recoveryFiles?.length) {
        if (stop?.reason !== 'recovery') console.log(bullet(quoted(r.receipt) + ' — ' + t('ui.operation.modRecoveryRequired'), 'warn'));
        for (const { path, backup, reviewPath } of r.recoveryFiles) {
          const source = backup ? t('ui.operation.modRecoveryBackup', { backup: quoted(backup) })
            : t('ui.operation.modRecoveryUnverified');
          console.log('    ' + quoted(path) + ' — ' + source);
          if (reviewPath) console.log('      ' + t('ui.operation.modRecoveryReview') + ' — ' + quoted(reviewPath));
        }
        continue;
      }
      if (stop) continue;
      console.log(bullet(quoted(r.receipt) + ' — ' + t(dryRun ? 'cli.msg.removalPlan' : 'cli.msg.removalResult', {
        removed: r.removed.length, restored: r.restored.length, missing: r.missing.length, kept: r.keptModified.length,
      }), r.receiptRetained ? 'warn' : 'ok'));
    }
    if (dryRun) console.log(c.dim('  ' + t('cli.msg.dryRunNothing')));
  });
  return stop || results.some(r => r.receiptRetained) ? 1 : 0;
}

/* -------------------------------------------------------------------- mods */

function modError(error: unknown, loaderId?: string): never {
  if (pendingFailure(error)) throw error;
  if (!(error instanceof Error) || ![
    'ui.mods.ambiguous', 'ui.mods.stale', 'ui.mods.unsafe', 'ui.mods.conflict', 'ui.mods.busy', 'ui.mods.registryReview',
    'ui.mods.chooseHost', 'ui.mods.sharedHost', 'ui.mods.claimed', 'ui.mods.record', 'ui.mods.limit', 'ui.mods.installPending',
    'ui.mods.receiptUnsupported', 'ui.modProfiles.status.pending',
  ].includes(error.message)) throw error;
  const choose = error.message === 'ui.mods.chooseHost' || (error.message === 'ui.mods.ambiguous' && !loaderId);
  throw new Error(t(error.message) + (choose ? ' ' + t('cli.modTarget.hint') : ''));
}

// A missing or repeated --loader must never turn into an unqualified write.
function modWriteLoader(ctx: Ctx, add: boolean): string | undefined {
  const invalid = () => new Error(t('cli.modTarget.invalid'));
  for (const [key, value] of Object.entries(ctx.flags)) {
    if (['dry-run', 'json', 'color', 'no-color', 'trace'].includes(key) && value === true) continue;
    if ((key === 'locale' || key === 'loader' || (add && key === 'name')) && typeof value === 'string' && value.trim()) continue;
    throw invalid();
  }
  const loader = str(ctx.flags, 'loader');
  if (loader !== undefined && !ctx.reg.loaders.some(l => l.id === loader && l.modLayout)) {
    modError(new Error(add ? 'ui.mods.chooseHost' : 'ui.mods.stale'));
  }
  return loader;
}

function modRestoreLines(files: Exclude<ModRemovalPreview, { action: 'hold' }>['files']) {
  const lines: string[] = [];
  const add = (key: string, file: string) => lines.push(t('ui.modRemovalReview.preview.file.' + key) + ' — ' + quoted(file));
  for (const file of files) {
    if (!file.alreadyRestored) add(file.replace ? 'replace' : 'restore', file.path);
    if (file.remove) add('remove', file.remove);
    for (const directory of file.directories ?? []) add('directory', directory);
  }
  return lines;
}

// Match the desktop security controller's Defender metadata checks.
function validDefenderVersion(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 64 && /^\d+(?:\.\d+){1,3}$/.test(value);
}

function modRestoreScan() {
  const scanner = createSecurityScanner();
  return async (file: string, sha256: string) => {
    let scan;
    try { scan = await scanner.scanTarget(file); }
    catch { throw new Error('ui.security.block.notChecked'); }
    if (scan?.verdict === 'attention') throw new Error('ui.security.block.attention');
    if (scan?.reason === 'target-changed') throw new Error('ui.security.block.changed');
    const fingerprint = scan?.fingerprint;
    if (scan?.verdict !== 'clean' || scan.provider !== 'microsoft-defender' ||
        !validDefenderVersion(scan.engineVersion) || !validDefenderVersion(scan.signatureVersion) ||
        fingerprint?.scope !== 'file' || fingerprint.files !== 1 ||
        !Number.isSafeInteger(fingerprint.bytes) || fingerprint.bytes < 0 || fingerprint.bytes > 100 * 1024 ** 3 ||
        typeof fingerprint.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint.sha256)) {
      throw new Error('ui.security.block.notChecked');
    }
    if (fingerprint.sha256 !== sha256) throw new Error('ui.security.block.changed');
  };
}

// Approval is scoped to one exact operation. Restoring files never grants
// permission to discard copies, even when both steps would now be possible.
async function approveModRemoval(ctx: Omit<Ctx, 'reg'>, root: string, action: 'cleanup' | 'restore'): Promise<number> {
  const key = 'ui.modRemovalReview.' + action + '.';
  const fail = (reason: string) => {
    const error = t(reason);
    out(ctx, { error }, () => console.error(error));
    return 1;
  };
  const approve = async (message: string, lines: string[] = [], mixed = false) => {
    if (!ctx.json) {
      console.log(message);
      console.log(t(key + (mixed ? 'originalsScope' : 'scope')));
      for (const line of lines) console.log('  ' + line);
    }
    if (ctx.flags.yes) return true;
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      fail(key + (mixed ? 'requireOriginals' : 'console'));
      return false;
    }
    if (await confirmChoice(action, key + 'console', key + 'prompt')) return true;
    fail(key + 'cancelled');
    return false;
  };
  let reviewed = false;
  // Never inspect an unvalidated game path. A switch takes precedence
  // over removal, which can itself precede a suspended settings save.
  const switchPending = async () => reviewed && (await writeBlock(root))?.code === 'switch';
  try {
    const { review, cleanup, restore } = await prepareModRemovalPreview(root);
    const { preview } = review;
    reviewed = !!preview;
    if (await switchPending()) return reportBlock(ctx, pendingInfo('switch'));
    if (review.status !== 'found') return fail(key + 'unavailable');
    if (action === 'restore') {
      if (!restore || preview?.action !== 'restore' || preview.canRestore !== true || !preview.files.length) {
        return fail(key + 'unavailable');
      }
      const mixed = preview.includesOriginals === true;
      if (!mixed && preview.files.some(file => file.replace || file.remove !== undefined ||
          file.alreadyRestored || file.directories?.length)) return fail(key + 'unavailable');
      if (!mixed && ctx.flags['include-originals']) return fail('cli.modTarget.recoveryUsage');
      if (mixed && ctx.flags.yes && !ctx.flags['include-originals']) return fail(key + 'requireOriginals');
      const lines = mixed ? modRestoreLines(preview.files) : preview.files.map(file => quoted(file.path));
      if (!lines.length) return fail(key + 'unavailable');
      const message = t(key + (mixed ? 'originalsMessage' : 'message'), { count: preview.files.length });
      if (!await approve(message, lines, mixed)) return 1;
      if (await switchPending()) return reportBlock(ctx, pendingInfo('switch'));
      const scanSource = modRestoreScan();
      const { restored } = mixed ? await restore(scanSource, { includeOriginals: true }) : await restore(scanSource);
      out(ctx, { restored }, () => console.log(t(key + (mixed ? 'originalsDone' : 'done'), { restored })));
      return 0;
    }
    if (!cleanup || (preview?.action !== 'keep' && preview?.action !== 'cleanup')) return fail(key + 'unavailable');
    if (!await approve(t(key + preview.action, { copies: preview.copies, retained: preview.retained }))) return 1;
    if (await switchPending()) return reportBlock(ctx, pendingInfo('switch'));
    const { removed } = await cleanup();
    out(ctx, { removed }, () => console.log(t(key + 'done', { removed })));
    return 0;
  } catch (error) {
    if (await switchPending()) return reportBlock(ctx, pendingInfo('switch'));
    const allowed = ['ui.mods.removalPending', 'ui.security.block.attention', 'ui.security.block.changed', 'ui.security.block.notChecked'];
    return fail(error instanceof Error && allowed.includes(error.message) ? error.message : 'ui.mods.stale');
  }
}

// An install may stop before the receipt exists. Do not infer ownership
// from visible files, or require registry access to review a local journal.
export async function cmdModInstallations(ctx: Omit<Ctx, 'reg'>): Promise<number> {
  const { args, flags } = ctx;
  const label = (key: string) => t('cli.modInstallations.' + key);
  const fail = (error: string) => {
    if (Object.hasOwn(flags, 'json')) console.log(quoted({ error }));
    else console.error(error);
    return 1;
  };
  const { action, revision, yes, 'game-closed': closed, ...readFlags } = flags;
  const write = [action, revision, yes, closed].some(value => value !== undefined);
  if (!write && validPipeFlags(flags) && flags.help && args.length === 1 && !flags.json && !flags.write) {
    console.log(label('usage'));
    return 0;
  }
  const target = args[1];
  if (!validPipeFlags(readFlags) || flags.help || flags.write || args.length !== 2 || !target?.trim() ||
      target.split(/[\\/]/).includes('..') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(target) && (/^[\\/]/.test(target) || target.includes(':')))) {
    return fail(label('usage'));
  }
  // A standalone CLI does not own the launcher's game session. Require an
  // explicit confirmation that it is closed, separately from the operation.
  const approved = (action === 'close' || action === 'finish' || action === 'restore' || action === 'finalize') &&
    yes === true && closed === true && typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision);
  if (write && !approved) return fail(label('usage'));
  const root = await localModRoot(target).catch(() => undefined);
  if (!root || path.parse(root).root === root || root.split(/[\\/]/).includes('..')) return fail(t('cli.modProfiles.game'));
  if (approved) {
    try {
      await resolveModInstallation(root, revision, action, action === 'restore' ? { scanSource: modRestoreScan() } : {});
      out(ctx, { resolved: action }, () => console.log(bullet(label('done.' + action), 'ok')));
      return 0;
    } catch (error) {
      const blocked = pendingFailure(error);
      if (blocked) return reportBlock(ctx, blocked);
      const allowed = ['ui.mods.stale', 'ui.mods.unsafe', 'ui.mods.busy', 'ui.mods.installPending', 'ui.mods.receiptUnsupported',
        'ui.security.block.attention', 'ui.security.block.changed', 'ui.security.block.notChecked'];
      return fail(error instanceof Error && allowed.includes(error.message) ? t(error.message) : label('unsafe'));
    }
  }
  const review = await reviewModInstallations(root);
  if (ctx.json) console.log(quoted(review));
  else {
    console.log(heading(label('title')));
    console.log(bullet(label(review.status), review.status === 'unsafe' ? 'warn' : 'info'));
    for (const item of review.items) {
      const prefix = item.firstInstall ? label('firstInstall') + ' · ' : '';
      console.log('  ' + prefix + quoted(item.name) + ' · ' + quoted(item.loaderId) + ' — ' + label('state.' + item.state));
      console.log('    ' + label('target') + ' — ' + quoted(item.file));
      console.log('    ' + label('receipt.' + item.receipt));
      if (!item.firstInstall && item.backup) {
        console.log('    ' + label(item.backupVerified ? 'backup' : 'unverifiedBackup') + ' — ' + quoted(item.backup));
      }
      if ((item.state === 'linked' || item.state === 'dll-linked') && item.temporary) {
        console.log('    ' + label('temporary') + ' — ' + quoted(item.temporary));
      }
      if (!item.actions.length) console.log('    ' + label(item.waitingForPublication ? 'waitingForPublication' : 'hold'));
      else {
        for (const choice of item.actions) {
          const copy = choice === 'finalize' && item.state === 'dll-linked' ? 'dllFinalize'
            : choice === 'close' && item.state === 'vacant' ? 'vacantClose' : choice;
          console.log('    --action ' + choice + ' · ' + label('action.' + copy));
        }
        console.log('    --revision ' + item.revision);
      }
    }
    if (review.items.some(item => item.actions.length)) console.log(label('confirm'));
  }
  return review.status === 'unsafe' ? 1 : 0;
}

// Recovery copies may remain even when the original loader and receipts
// are gone. Review just the selected directory without detecting a game.
export async function cmdModRecovery(ctx: Omit<Ctx, 'reg'>): Promise<number> {
  const { args, flags } = ctx;
  const usage = t('cli.modTarget.recoveryUsage');
  if (validPipeFlags(flags) && flags.help && args.length === 1 && !flags.json && !flags.write) {
    console.log(usage);
    return 0;
  }
  const target = args[1];
  const { cleanup, restore, yes, 'include-originals': originals, ...readFlags } = flags;
  const action = cleanup === true ? 'cleanup' : restore === true ? 'restore' : undefined;
  if (!validPipeFlags(readFlags) || flags.help || flags.write || args.length !== 2 || !target?.trim() ||
      (cleanup !== undefined && cleanup !== true) || (restore !== undefined && restore !== true) ||
      (originals !== undefined && (originals !== true || restore !== true || yes !== true)) ||
      (cleanup && restore) || (yes !== undefined && (yes !== true || !action)) || (action && ctx.json && !yes)) {
    if (Object.hasOwn(flags, 'json')) console.log(JSON.stringify({ error: usage }));
    else console.error(usage);
    return 1;
  }
  // Let the core reject traversal and ambiguous Windows roots before
  // path.resolve can erase '..' or silently supply a drive or directory.
  const direct = path.isAbsolute(target) || target.split(/[\\/]/).includes('..') ||
    (process.platform === 'win32' && target.includes(':'));
  const root = direct ? target : await localModRoot(target).catch(() => undefined);
  if (!root) {
    const error = t('cli.modProfiles.game');
    out(ctx, { error }, () => console.error(error));
    return 1;
  }
  if (action) return approveModRemoval(ctx, root, action);
  const review = await reviewModRemovalState(root);
  out(ctx, review, () => {
    const label = (key: string) => t('ui.modRemovalReview.' + key);
    console.log(heading(label(review.progress ? 'progressTitle' : 'title')));
    const status = review.progress ? 'progress.' + review.progress.phase : review.status;
    console.log(bullet(label(status), review.status === 'incomplete' || review.progress?.phase === 'uncertain' ? 'warn' : 'info'));
    const { preview } = review;
    if (preview) {
      console.log(bullet(label('preview.action.' + preview.action), preview.action === 'hold' ? 'warn' : 'info'));
      if (preview.action === 'hold') {
        console.log('  ' + label('preview.reason.' + preview.reason));
      } else {
        console.log('  ' + t('ui.modRemovalReview.preview.counts', { copies: preview.copies, retained: preview.retained }));
        for (const line of modRestoreLines(preview.files)) console.log('  ' + line);
        if (preview.action === 'restore' && preview.canRestore && preview.includesOriginals) {
          console.log(label('restore.originalsScope'));
          console.log(label('restore.requireOriginals'));
        } else if (preview.action === 'restore') {
          console.log(label(preview.canRestore ? 'restore.available' : 'restore.unavailable'));
        }
      }
    }
    for (const issue of review.issues) console.log(bullet(label('issue.' + issue), 'warn'));
    for (const folder of review.folders) {
      const details = folder.copies ? t('ui.modRemovalReview.count', { count: folder.copies })
        : label(folder.issues.length ? 'partial' : 'empty');
      console.log('  ' + quoted(folder.path) + ' — ' + details);
      for (const issue of folder.issues) console.log('  ' + bullet(label('issue.' + issue), 'warn'));
    }
    if (review.status !== 'clear') console.log(label(review.progress ? 'progressNote' : 'disclaimer'));
  });
  return review.status === 'incomplete' ? 1 : 0;
}

export async function cmdMods(ctx: Ctx): Promise<number> {
  const [sub, target, ...rest] = ctx.args;
  const toggle = sub === 'enable' || sub === 'disable';
  const loaderId = toggle || sub === 'add' ? modWriteLoader(ctx, sub === 'add') : undefined;
  if ((toggle || sub === 'add') && (!target?.trim() || rest.length !== 1 || !rest[0]?.trim())) {
    throw new Error(t('cli.modTarget.invalid'));
  }
  if (!sub || !target) {
    console.error('usage: indiedeck mods <list|installations|recovery|add|enable|disable> <game|path> [mod]');
    return 2;
  }
  const profile = await freshProfile(ctx.reg, target).catch(() => undefined);
  if (!profile) throw new Error(t('cli.modProfiles.game'));

  if (sub === 'list') {
    const mods = await listMods(ctx.reg, profile);
    const hosts = modHosts(ctx.reg, profile);
    const installations = await reviewModInstallations(profile.path);
    out(ctx, { mods, hosts: hosts.map((h) => ({ loader: h.loader.id, dir: h.dir })), installations }, () => {
      console.log(heading(`${profile.name} - mods`));
      if (installations.status !== 'clear') console.log(bullet(t('cli.modInstallations.list'), 'warn'));
      if (hosts.length === 0) {
        console.log(
          bullet(t('cli.msg.noModHost', undefined, 'No mod host for this game. Install a loader first (see `indiedeck plan`).'), 'warn'),
        );
        return;
      }
      for (const h of hosts) console.log(c.dim(`  ${h.loader.name} (--loader ${h.loader.id}) → ${h.dir}`));
      console.log();
      console.log(
        table(
          mods.map((m) => ({
            state: m.enabled ? c.green('on ') : c.dim('off'),
            name: m.name,
            kind: m.isDirectory ? 'folder' : 'file',
            loader: m.loaderId,
            size: formatBytes(m.sizeBytes),
          })),
          [
            { header: '', key: 'state', max: 4 },
            { header: t('cli.column.mod', undefined, 'MOD'), key: 'name', max: 46 },
            { header: t('cli.column.kind', undefined, 'KIND'), key: 'kind', max: 8 },
            { header: t('cli.column.host', undefined, 'HOST'), key: 'loader', max: 18 },
            { header: t('cli.column.size', undefined, 'SIZE'), key: 'size', align: 'right' },
          ],
        ),
      );
    });
    return 0;
  }

  if ((toggle || sub === 'add') && !bool(ctx.flags, 'dry-run')) {
    const blocked = await writeBlock(profile.path);
    if (blocked) return reportBlock(ctx, blocked);
  }
  if (sub === 'add') {
    const source = rest[0]!;
    const dryRun = bool(ctx.flags, 'dry-run');
    const installOptions: Parameters<typeof installModFromFile>[3] = { dryRun, ...(loaderId ? { loaderId } : {}) };
    const name = str(ctx.flags, 'name');
    if (name) installOptions.name = name;
    const result = await installModFromFile(ctx.reg, profile, source, installOptions)
      .catch((error: unknown) => modError(error, loaderId));
    out(ctx, result, () => {
      const target = { dir: result.host.dir, count: result.files.length, loader: result.host.loader.id };
      const summary = dryRun ? t('cli.modTarget.addPreview', target) : t('cli.msg.installedInto', target);
      console.log(bullet(summary, dryRun ? 'info' : 'ok'));
      const overlaps = new Set(result.overwrites);
      for (const f of result.files.filter(file => !overlaps.has(file)).slice(0, 12)) console.log(c.dim('    ' + quoted(f)));
      if (overlaps.size) {
        const key = dryRun ? 'cli.modTarget.willOverwrite' : 'cli.modTarget.overwritten';
        console.log(bullet(t(key, { count: overlaps.size }), 'warn'));
        for (const f of overlaps) console.log('    ' + quoted(f));
      }
    });
    return 0;
  }

  if (toggle) {
    const { setModEnabled } = await import('@indiedeck/core');
    const dryRun = bool(ctx.flags, 'dry-run');
    const result = await setModEnabled(ctx.reg, profile, rest[0]!, sub === 'enable', {
      dryRun, ...(loaderId ? { loaderId } : {}),
    }).catch((error: unknown) => modError(error, loaderId));
    out(ctx, result, () => {
      const action = sub === 'enable' ? t('cli.modTarget.enable') : t('cli.modTarget.disable');
      const label = dryRun ? t('cli.modTarget.preview', { action }) : action;
      console.log(bullet(`${label}  ${result.mod} (${result.strategy})`, dryRun ? 'info' : 'ok'));
      console.log(c.dim(`  ${result.from}${result.from === result.to ? '' : ' → ' + result.to}`));
    });
    return 0;
  }

  console.error(`unknown mods subcommand "${sub}"`);
  return 2;
}

/* -------------------------------------------------------------------- root */

export async function cmdRoot(ctx: Ctx): Promise<number> {
  const [sub, target] = ctx.args;
  const config = await loadConfig();

  if (!sub || sub === 'list') {
    out(ctx, config.roots, () => {
      console.log(heading(t('cli.heading.roots', undefined, 'Library roots')));
      if (config.roots.length === 0) console.log(bullet(t('ui.sidebar.noRoots', undefined, 'none configured'), 'warn'));
      for (const r of config.roots) console.log(bullet(r));
      console.log(c.dim(`\n  ${t('cli.msg.configAt', { path: path.join(defaultDataDir(), 'config.json') }, 'config: {path}')}`));
    });
    return 0;
  }
  if (!target) {
    console.error(`usage: indiedeck root ${sub} <path>`);
    return 2;
  }
  const updated = sub === 'add' ? await addRoot(target) : sub === 'remove' ? await removeRoot(target) : undefined;
  if (!updated) {
    console.error(`unknown root subcommand "${sub}"`);
    return 2;
  }
  out(ctx, updated.roots, () => console.log(bullet(`roots: ${updated.roots.join(', ') || 'none'}`, 'ok')));
  return 0;
}

/* ---------------------------------------------------------------- registry */

type ReleaseState = 'behind' | 'current' | 'ahead' | 'dynamic' | 'unknown';

function releaseState(pinned: string, latest: string): ReleaseState {
  if (pinned === 'latest') return 'dynamic';
  // compareVersions also understands Unity streams and arbitrary numeric
  // fragments. Only order plain release numbers from GitHub's stable feed.
  const numeric = (s: string) => /^\d+(?:\.\d+)*$/.test(s) && s.split('.').every((n) => Number.isSafeInteger(Number(n)));
  if (!numeric(pinned) || !numeric(latest)) return 'unknown';
  const order = compareVersions(pinned, latest);
  return order < 0 ? 'behind' : order > 0 ? 'ahead' : 'current';
}

export async function cmdRegistry(ctx: Ctx): Promise<number> {
  const sub = ctx.args[0] ?? 'check';

  if (sub === 'check') {
    const issues = validateRegistry(ctx.reg);
    const online: { component: string; pinned: string; latest: string; state: ReleaseState; stale: boolean | null }[] = [];

    if (bool(ctx.flags, 'online')) {
      const repos = new Map<string, string>();
      for (const translator of ctx.reg.translators) {
        const stable = translator.versions.find((v) => v.channel === 'stable');
        if (translator.repo && stable) repos.set(translator.repo, stable.version);
      }
      // Multiple loaders can share one repo, e.g. stable BepInEx 5 and preview 6.
      for (const loader of ctx.reg.loaders) {
        const stable = loader.versions.find((v) => v.channel === 'stable' && v.assets.x64?.type === 'github-release');
        const repo = stable?.assets.x64?.repo;
        if (repo && stable) repos.set(repo, stable.version);
      }
      for (const [repo, pinned] of repos) {
        try {
          const latest = (await latestReleaseTag(repo)).tag.replace(/^v(?=\d)/i, '');
          if (!latest || /[\x00-\x20\x7f]/.test(latest)) throw new Error('Invalid release tag.');
          const state = releaseState(pinned, latest);
          const stale = state === 'unknown' || state === 'dynamic' ? null : state === 'behind';
          online.push({ component: repo, pinned, latest, state, stale });
        } catch (err) {
          online.push({ component: repo, pinned, latest: `error: ${(err as Error).message}`, state: 'unknown', stale: null });
        }
      }
    }

    out(ctx, { issues, online, updated: ctx.reg.meta.updated }, () => {
      console.log(heading(t('cli.heading.registryCheck', undefined, 'Registry self-check')));
      console.log(
        bullet(
          t(
            'cli.msg.registryCounts',
            {
              engines: ctx.reg.engines.length,
              loaders: ctx.reg.loaders.length,
              translators: ctx.reg.translators.length,
              rules: ctx.reg.compat.rules.length,
              fonts: ctx.reg.fonts.bundles.length,
            },
            '{engines} engines, {loaders} loaders, {translators} translators, {rules} compat rules, {fonts} font bundles',
          ),
        ),
      );
      if (issues.length === 0) console.log(bullet(t('cli.msg.noStructuralIssues', undefined, 'no structural issues'), 'ok'));
      for (const i of issues) console.log(bullet(`${i.where}: ${i.message}`, i.level === 'error' ? 'err' : 'warn'));

      if (online.length > 0) {
        console.log(heading(t('cli.heading.upstream', undefined, 'Upstream releases')));
        console.log(
          table(
            online.map((o) => ({
              repo: o.component,
              pinned: o.pinned,
              latest: o.stale ? c.yellow(o.latest) : o.latest,
              state: o.state === 'current' ? c.green(o.state) : o.state === 'dynamic' ? c.dim(o.state) : c.yellow(o.state),
            })),
            [
              { header: t('cli.column.repo', undefined, 'REPO'), key: 'repo', max: 40 },
              { header: t('cli.column.pinned', undefined, 'PINNED'), key: 'pinned', max: 16 },
              { header: t('cli.column.latest', undefined, 'LATEST'), key: 'latest', max: 28 },
              { header: '', key: 'state', max: 10 },
            ],
          ),
        );
      }
    });
    return issues.some((i) => i.level === 'error') ? 1 : 0;
  }

  if (sub === 'show') {
    out(ctx, ctx.reg, () => {
      console.log(heading(t('cli.heading.engines', undefined, 'Engines')));
      console.log(
        table(
          ctx.reg.engines.map((e) => ({
            id: engineBadge(e.id),
            name: e.name,
            loaders: e.loaders.join(', ') || c.dim('-'),
            translators: e.translators.join(', '),
          })),
          [
            { header: t('cli.column.id', undefined, 'ID'), key: 'id', max: 16 },
            { header: t('cli.column.engine', undefined, 'ENGINE'), key: 'name', max: 26 },
            { header: t('cli.column.loaders', undefined, 'LOADERS'), key: 'loaders', max: 40 },
            { header: t('cli.column.translators', undefined, 'TRANSLATORS'), key: 'translators', max: 46 },
          ],
        ),
      );
    });
    return 0;
  }

  console.error(`unknown registry subcommand "${sub}"`);
  return 2;
}

/* ------------------------------------------------------------------- stats */

export async function cmdStats(ctx: Ctx): Promise<number> {
  const saved = await loadLibrary();
  const index = { ...saved, games: saved.games.map((g) => localiseProfile(ctx.reg, g)) };
  const stats = libraryStats(index);
  out(ctx, stats, () => {
    console.log(heading(t('cli.heading.library', undefined, 'Library')));
    console.log(
      bullet(
        t(
          'cli.msg.scannedAt',
          { count: stats.total, when: index.scannedAt ? index.scannedAt.slice(0, 16).replace('T', ' ') : t('cli.msg.never', undefined, 'never') },
          '{count} games, scanned {when}',
        ),
      ),
    );
    console.log(
      table(
        stats.byEngine.map((e) => ({ engine: engineBadge(e.engineId), count: String(e.count), bar: '█'.repeat(Math.round((e.count / stats.total) * 30)) })),
        [
          { header: t('cli.column.engine', undefined, 'ENGINE'), key: 'engine', max: 20 },
          { header: t('cli.column.n', undefined, 'N'), key: 'count', align: 'right' },
          { header: '', key: 'bar', max: 30 },
        ],
      ),
    );
    console.log(
      bullet(t('cli.msg.scanSummary', { translated: stats.withTranslator, loaders: stats.withLoader }, 'translator installed: {translated}  mod loader installed: {loaders}')),
    );
    console.log(c.dim(`  ${t('cli.msg.cacheAt', { path: defaultCacheDir() }, 'cache: {path}')}`));
  });
  return 0;
}

/* ------------------------------------------------------------------ detect */

export async function cmdDetect(ctx: Ctx): Promise<number> {
  const target = ctx.args[0];
  if (!target) {
    console.error('usage: indiedeck detect <path>');
    return 2;
  }
  const profile: GameProfile | undefined = detectGame(ctx.reg, target, { deep: true, measureSize: bool(ctx.flags, 'size') });
  if (!profile) {
    console.error(c.red(`No known engine detected in ${path.resolve(target)}`));
    return 1;
  }
  return cmdInfo({ ...ctx, args: [profile.path] });
}

/* ------------------------------------------------------------------- check */

export async function cmdCheck(ctx: Ctx): Promise<number> {
  const options = await resolveOptions(ctx);
  const auditOptions = { targetLanguage: options.targetLanguage, endpoint: options.endpoint };
  const target = ctx.args[0];

  if (target) {
    const profile = await resolveGameArg(ctx.reg, target, { deep: true });
    const audit = auditGame(ctx.reg, profile, auditOptions);
    out(ctx, audit, () => {
      console.log(heading(t('cli.heading.issues', { name: profile.name, count: audit.issues.length }, '{name} - {count} issue(s)')));
      if (audit.issues.length === 0) console.log(bullet(t('cli.msg.nothingToFix', undefined, 'nothing to fix'), 'ok'));
      for (const i of audit.issues) {
        console.log(bullet(`${c.dim(`[${i.code}]`)} ${i.message}`, severityTone(i.severity)));
        if (i.fix) console.log(c.dim(`      -> ${i.fix}`));
      }
    });
    return audit.issues.some((i) => i.severity === 'block') ? 1 : 0;
  }

  const index = await loadLibrary();
  if (index.games.length === 0) {
    console.error(
      `${c.yellow(t('cli.msg.emptyLibrary', undefined, 'Library is empty.'))} ${t('cli.msg.runScanFirst', undefined, 'Run `indiedeck scan <path>` first.')}`,
    );
    return 2;
  }
  const audits = auditLibrary(ctx.reg, index.games, auditOptions);
  const summary = summariseAudit(audits);

  out(ctx, { summary, audits }, () => {
    console.log(
      heading(
        t(
          'cli.heading.libraryCheck',
          { count: summary.gamesWithIssues, total: index.games.length },
          'Library check - {count} of {total} games need attention',
        ),
      ),
    );
    console.log(
      table(
        summary.byCode.map((b) => ({ code: b.code, count: String(b.count), sev: b.severity })),
        [
          { header: t('cli.column.issue', undefined, 'ISSUE'), key: 'code', max: 32 },
          { header: t('cli.column.games', undefined, 'GAMES'), key: 'count', align: 'right' },
          { header: t('cli.column.severity', undefined, 'SEVERITY'), key: 'sev', max: 10 },
        ],
      ),
    );
    const limit = Number(str(ctx.flags, 'limit') ?? 15);
    for (const audit of audits.slice(0, limit)) {
      console.log(heading(audit.name));
      for (const i of audit.issues) {
        console.log(bullet(`${c.dim(`[${i.code}]`)} ${i.message}`, severityTone(i.severity)));
        if (i.fix && bool(ctx.flags, 'verbose')) console.log(c.dim(`      -> ${i.fix}`));
      }
    }
    if (audits.length > limit) console.log(c.dim(`\n  ${t('cli.msg.andMore', { count: audits.length - limit }, '... and {count} more (--limit N)')}`));
  });
  return 0;
}

/* ------------------------------------------------------------------ config */

function tierBadge(tier: string[]): string {
  if (tier.includes('official')) return c.green('official API');
  if (tier.includes('local')) return c.cyan('local');
  if (tier.includes('free')) return c.yellow('free') + (tier.includes('unofficial') ? c.dim(' / unofficial') : '');
  return c.dim(tier.join(', '));
}

async function confirmChoice(choice: string, consoleKey: string, promptKey = 'cli.msg.recoveryConfirm'): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(t(consoleKey));
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<boolean>(resolve => {
      reader.once('close', () => resolve(false));
      reader.once('SIGINT', () => resolve(false));
      reader.question(t(promptKey, { choice }), answer => resolve(answer === choice));
    });
  } finally { reader.close(); }
}

async function cmdConfigRecovery(ctx: Ctx): Promise<number> {
  const flags = ctx.flags;
  const choice = flags['resolve-recovery'];
  const check = flags['check-recovery'];
  const target = ctx.args[0];
  // Validate everything before resolving a library entry or reading game files.
  // Presence-only flags may not be assigned values or repeated via aliases.
  const valid = Object.entries(flags).every(([key, value]) => {
    if (key === 'resolve-recovery') return value === 'keep' || value === 'restore';
    if (key === 'translator') return value === 'xunity-autotranslator';
    if (key === 'locale') return typeof value === 'string' && value.length > 0;
    return ['check-recovery', 'dry-run', 'json', 'color', 'no-color'].includes(key) && value === true;
  });
  if (!valid || !target || ctx.args.length !== 1 || (check === true && choice !== undefined) ||
      (flags.color && flags['no-color'])) throw new Error(t('core.paths.invalid'));

  const home = defaultDataDir();
  const profile = await resolveGameArg(ctx.reg, target, { dataDir: home, deep: false });
  const plan = await planXUnityRecovery(profile, home);
  const { state, availability, choices, backup } = plan;
  const blocked = plan.blockedBy && pendingInfo(plan.blockedBy);
  out(ctx, { state, target: plan.target, backup, availability, choices, ...(blocked && { blockedBy: blocked.code, ...blocked }) }, () => {
    console.log(heading(t('core.paths.recovery.check')));
    const comparison = availability === 'ready' && state === 'different'
      ? choices.includes('keep') ? 'completedWrite' : 'partialWrite'
      : state;
    console.log(t('core.paths.recovery.' + comparison));
    if (plan.target) console.log(t('core.paths.recovery.target') + '  ' + plan.target);
    if (backup) console.log(t('core.paths.recovery.backup') + '  ' + backup);
    if (blocked) console.log(bullet(blocked.error, 'warn'));
    else if (availability !== state) console.log(t('core.paths.recovery.' + availability));
    for (const option of choices) console.log('  --resolve-recovery ' + option + '  ' + t('core.paths.recovery.' + option));
    console.log(t('core.paths.recovery.scope'));
    if ((choice === 'keep' || choice === 'restore') && choices.includes(choice)) {
      console.log(t(choice === 'keep' ? 'core.paths.recovery.keepImpact' : 'core.paths.recovery.restoreImpact'));
    }
  });
  if (check || ctx.json || flags.json || flags['dry-run']) return 0;
  if (blocked || (choice !== 'keep' && choice !== 'restore') || availability !== 'ready' || !choices.includes(choice)) {
    return 1;
  }
  if (!(await confirmChoice(choice, 'cli.msg.recoveryConsole'))) {
    console.log(t('cli.msg.recoveryCancelled'));
    return 1;
  }

  // Re-detect the reviewed folder itself. A library lookup can fall back to
  // a stale cached profile, and a new plan would discard the original review.
  const current = detectGame(ctx.reg, profile.path, { deep: false });
  if (!current || current.path !== profile.path || current.engineId !== 'unity') throw new Error(t('core.paths.recovery.stale'));
  const pending = await writeBlock(current.path);
  if (pending && pending.code !== 'saving') return reportBlock(ctx, pending);
  const result = await resolveXUnityRecovery(current, home, plan, choice);
  console.log(t('core.paths.recovery.done'));
  if (result.retained) console.log(t('core.paths.recovery.retained', { path: result.retained }));
  return 0;
}

/** A host names a fixed layout, never an INI path supplied by the caller.
 * The discovery-only branch doesn't open the INI. All saves require a new
 * console confirmation, even if there were no validation warnings. */
async function cmdConfigSelection(ctx: Ctx): Promise<number> {
  const { flags, args, reg } = ctx;
  const host = flags['select-host'];
  const invalid = () => new Error(t('core.paths.selection.cliInvalid'));
  const id = 'xunity-autotranslator';
  const schema = reg.configSchemas.get(id);
  const valid = Object.entries(flags).every(([key, value]) => {
    if (key === 'select-host' || key === 'set') return true;
    if (key === 'translator') return value === id;
    if (key === 'locale') return typeof value === 'string' && value.length > 0;
    return ['dry-run', 'json', 'color', 'no-color'].includes(key) && value === true;
  });
  if (!valid || args.length !== 1 || !args[0] || !schema || (flags.color && flags['no-color']) ||
      typeof host !== 'string' || !xunityLayouts.some(item => item.variants.includes(host)) || host.endsWith('-il2cpp')) {
    throw invalid();
  }
  const seen = new Set<string>();
  const pairs = flags.set === undefined ? [] : Array.isArray(flags.set) ? flags.set : [flags.set];
  const changes = pairs.map(pair => {
    if (typeof pair !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(pair)) throw invalid();
    const at = pair.indexOf('=');
    const key = pair.slice(0, at);
    if (at <= 0 || seen.has(key) || !schema.settings.some(item => item.id === key && isXUnityEditSetting(item))) throw invalid();
    seen.add(key);
    return { id: key, value: pair.slice(at + 1) };
  });

  const profile = await resolveGameArg(reg, args[0], { deep: changes.length > 0 });
  if (changes.length && !ctx.json && !flags.json && !flags['dry-run']) {
    const blocked = await writeBlock(profile.path);
    if (blocked) return reportBlock(ctx, blocked);
  }
  // Collect the paths after the editor read. The dry run below rechecks
  // that the editor snapshot still covers this set of files and receipts.
  const config = changes.length ? await readGameConfig(reg, reg.configSchemas, profile, id, { selectedHost: host }) : undefined;
  const review = await inspectXUnityPaths(profile);
  const selected = xunityEditChoices(review).find(item => item.host === host);
  if (!selected) throw new Error(t('core.paths.selection.cliUnavailable'));
  const target = selected.path;
  const preserved = review.candidates.filter(item => item.state === 'present' && item.path !== target).map(item => item.path);
  const preview = { host, target, preserved, written: false };
  // Game-controlled text must not be able to overwrite the prompt.
  const safe = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�');
  const showPaths = () => {
    console.log(heading(t('core.paths.host.' + host) + '  ' + target));
    console.log(c.dim(safe(profile.path)));
    for (const file of preserved) console.log('  ' + t('core.paths.selection.cliPreserve') + '  ' + file);
    console.log(t('core.paths.selection.cliScope'));
  };
  if (!config) {
    out(ctx, preview, showPaths);
    return 0;
  }
  if (config.location.path !== target || !config.location.exists) throw new Error(t('core.paths.stale'));
  const plan = planConfigChanges(schema, config, changes, { fontBundles: profile.installedFontBundles });
  if (plan.valid) await writeGameConfig(profile, config, plan, { dryRun: true });
  const publicPlan = redactConfigPlan(plan);
  out(ctx, { ...preview, plan: publicPlan }, () => {
    showPaths();
    for (const change of publicPlan.changes) {
      console.log('  ' + change.id + '  ' + JSON.stringify(safe(change.from)) + ' → ' + JSON.stringify(safe(change.to)));
    }
    for (const issue of publicPlan.issues) {
      console.log(bullet(safe(issue.message), issue.severity === 'error' ? 'err' : issue.severity === 'warn' ? 'warn' : 'info'));
    }
  });
  if (!plan.valid) return 1;
  if (ctx.json || flags.json || flags['dry-run'] || !plan.changes.length) return 0;
  if (!(await confirmChoice(host, 'core.paths.selection.cliConsole'))) {
    console.log(t('core.paths.selection.cliCancelled'));
    return 1;
  }
  const current = detectGame(reg, profile.path, { deep: true });
  if (!current || current.path !== profile.path || current.engineId !== 'unity') throw new Error(t('core.paths.stale'));
  const pending = await writeBlock(current.path);
  if (pending) return reportBlock(ctx, pending);
  const result = await writeGameConfig(current, config, plan, { recoveryHome: defaultDataDir() });
  if (result.recoveryPending) {
    console.log(t('core.paths.interrupted'));
    console.log(t('core.paths.recovery.check') + '  --check-recovery');
    return 1;
  }
  console.log(t('cli.msg.configWritten', { count: result.changed }) + ' → ' + result.path);
  if (result.backup) console.log(t('cli.msg.backedUp', { path: result.backup }));
  return 0;
}

// A malformed preview must never become a write or a read with --reveal.
// Never echo a malformed pair because it may contain a credential.
function configEdits(ctx: Ctx) {
  const { flags, args } = ctx;
  if (!Object.hasOwn(flags, 'set')) return [];
  const valid = Object.entries(flags).every(([key, value]) => {
    if (key === 'set') return true;
    if (key === 'locale' || key === 'translator') return typeof value === 'string' && value.trim() !== '';
    return ['dry-run', 'yes', 'expert', 'reveal', 'providers', 'json', 'color', 'no-color', 'trace'].includes(key) && value === true;
  });
  if (!valid || args.length !== 1 || !args[0]?.trim() || (flags.color && flags['no-color'])) return;
  const edits = [];
  const seen = new Set<string>();
  for (const pair of Array.isArray(flags.set) ? flags.set : [flags.set]) {
    if (typeof pair !== 'string' || /[\r\n\0]/.test(pair)) return;
    const at = pair.indexOf('=');
    if (at < 1) return;
    const id = pair.slice(0, at).trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    edits.push({ id, value: pair.slice(at + 1) });
  }
  return edits;
}

function invalidConfigEdit(ctx: Ctx) {
  const error = t('cli.msg.configUsage');
  out({ json: Object.hasOwn(ctx.flags, 'json') }, { error }, () => console.error(error));
  return 2;
}

export async function cmdConfig(ctx: Ctx): Promise<number> {
  if (Object.hasOwn(ctx.flags, 'select-host')) return cmdConfigSelection(ctx);
  if (Object.hasOwn(ctx.flags, 'check-recovery') || Object.hasOwn(ctx.flags, 'resolve-recovery')) {
    return cmdConfigRecovery(ctx);
  }
  const modes = ['paths', 'compare-paths'].filter(key => Object.hasOwn(ctx.flags, key));
  const sets = modes.length ? [] : configEdits(ctx);
  if (!sets) return invalidConfigEdit(ctx);
  const target = ctx.args[0];
  if (!target) {
    console.error('usage: indiedeck config <game|path> [--paths | --compare-paths | --select-host <host> [--set id=value ...] | --check-recovery | --resolve-recovery <keep|restore> | --set id=value ...] [--dry-run] [--expert] [--reveal] [--providers]');
    return 2;
  }

  if (modes.length) {
    if (modes.length !== 1 || ctx.flags[modes[0]!] !== true ||
        ctx.args.length !== 1 || (ctx.flags.translator !== undefined &&
        ctx.flags.translator !== 'xunity-autotranslator') || ['set', 'reveal', 'expert', 'providers'].some(key => Object.hasOwn(ctx.flags, key))) {
      throw new Error(t('core.paths.invalid'));
    }
    const profile = await resolveGameArg(ctx.reg, target, { deep: false });
    if (modes[0] === 'compare-paths') {
      const report = await compareXUnityPaths(ctx.reg, profile);
      out(ctx, report, () => {
        console.log(heading(t('core.paths.compare')));
        console.log(report.previousPath + ' → ' + report.expectedPath);
        for (const item of report.changes) console.log('  ' + item.label + ' · ' + t('core.paths.' + item.difference));
        if (!report.changes.length) console.log(t('core.paths.same'));
        console.log(t('core.paths.compareScope'));
      });
      return 0;
    }
    const review = await inspectXUnityPaths(profile);
    out(ctx, review, () => {
      console.log(heading(t('core.paths.title')));
      console.log(t('core.paths.' + review.status));
      if (review.hosts.length) console.log(review.hosts.map(host => t('core.paths.host.' + host)).join(' · '));
      if (review.nestedIPA) console.log(t('core.paths.nested'));
      if (review.expectedPath) console.log(t('core.paths.expected', { path: review.expectedPath }));
      for (const candidate of review.candidates) {
        const label = t('core.paths.file.' + candidate.state);
        console.log('  ' + label + '  ' + candidate.path + (candidate.legacy ? ' · ' + t('core.paths.old') : ''));
      }
      console.log(t('core.paths.scope'));
      for (const choice of xunityEditChoices(review)) console.log('  --select-host ' + choice.host + '  ' + choice.path);
      if (review.status === 'interrupted') console.log(t('core.paths.recovery.check') + '  --check-recovery');
    });
    return 0;
  }

  const profile = await resolveGameArg(ctx.reg, target, { deep: true });
  const schemas = ctx.reg.configSchemas as Map<string, ConfigSchema>;
  const translatorId =
    str(ctx.flags, 'translator') ??
    profile.installedTranslators.find((t) => schemas.has(t.translatorId))?.translatorId ??
    'xunity-autotranslator';

  const schema = schemas.get(translatorId);
  if (!schema) {
    if (sets.length) return invalidConfigEdit(ctx);
    console.error(c.red('error:') + ' no config schema for "' + translatorId + '".');
    return 1;
  }
  if (sets.some(({ id }) => !schema.settings.some(item => item.id === id) &&
      !schema.providers.some(provider => provider.fields.some(field => id === 'provider:' + provider.id + ':' + field.key)))) {
    return invalidConfigEdit(ctx);
  }
  if (translatorId === 'xunity-autotranslator' && sets.length && !bool(ctx.flags, 'dry-run') && !bool(ctx.flags, 'providers')) {
    const blocked = await writeBlock(profile.path);
    if (blocked) return reportBlock(ctx, blocked);
  }

  const config = await readGameConfig(ctx.reg, schemas, profile, translatorId, {
    revealSecrets: bool(ctx.flags, 'reveal'),
  });

  if (bool(ctx.flags, 'providers')) {
    out(ctx, config.providers, () => {
      console.log(heading(t('cli.heading.engineList', { translator: config.translatorName }, '{translator} - translation engines')));
      console.log(
        table(
          config.providers.map((p) => ({
            sel: p.selected ? c.green('*') : ' ',
            id: p.provider.id,
            label: p.provider.label,
            tier: tierBadge(p.provider.tier),
            needs: p.provider.fields.filter((f) => f.required).map((f) => f.label).join(', ') || c.dim(t('cli.msg.nothing', undefined, 'nothing')),
          })),
          [
            { header: '', key: 'sel', max: 2 },
            { header: t('cli.column.id', undefined, 'ID'), key: 'id', max: 26 },
            { header: t('cli.column.engine', undefined, 'ENGINE'), key: 'label', max: 28 },
            { header: t('cli.column.kind', undefined, 'KIND'), key: 'tier', max: 22 },
            { header: t('cli.column.requires', undefined, 'REQUIRES'), key: 'needs', max: 30 },
          ],
        ),
      );
      for (const p of config.providers) {
        if (!p.provider.languages) continue;
        console.log(c.dim('  ' + p.provider.label + ': ' + p.provider.languages.source.join('/') + ' -> ' + p.provider.languages.target.join('/')));
      }
    });
    return 0;
  }

  if (sets.length === 0) {
    out(ctx, config, () => {
      console.log(heading(profile.name + ' - ' + config.translatorName));
      const version = config.detected.version ?? 'unknown';
      console.log(
        c.dim(
          '  ' +
            t(
              'cli.msg.versionFrom',
              { version, source: config.detected.source, confidence: config.detected.confidence },
              'version {version} (from {source}, {confidence})',
            ) +
            '  ·  ' +
            config.location.path +
            (config.location.exists ? '' : ' ' + c.yellow(t('cli.msg.notCreatedYet', undefined, '[not created yet]'))),
        ),
      );
      console.log(
        c.dim(
          '  ' +
            t(
              'cli.msg.schemaDescribes',
              { described: config.coverage.described, total: config.coverage.total },
              'schema describes {described} of {total} keys in the file',
            ),
        ),
      );
      for (const warning of config.warnings) console.log(bullet(warning.text, 'warn'));

      let category = '';
      for (const value of config.values) {
        if (value.category !== category) {
          category = value.category;
          const label = schema.categories.find((x) => x.id === category)?.label ?? category;
          console.log(heading(label));
        }
        const marker = value.isDefault ? c.dim(' ' + t('cli.msg.default', undefined, '(default)')) : '';
        const flags = [value.assumed ? c.yellow('assumed') : '', value.deprecated ? c.dim('deprecated') : '']
          .filter(Boolean)
          .join(' ');
        const shown = value.value === '' ? c.dim('(empty)') : value.value;
        console.log('  ' + c.dim(value.id.padEnd(38)) + ' ' + shown.padEnd(24) + marker + (flags ? ' ' + flags : ''));
      }

      const selected = config.providers.find((p) => p.selected);
      if (selected && selected.fields.length > 0) {
        console.log(heading(t('cli.heading.credentials', { provider: selected.provider.label }, '{provider} credentials')));
        for (const field of selected.fields) {
          const shown = field.value === '' ? c.dim('(empty)') : field.value;
          const missing = field.required && !field.value ? c.red('  required') : '';
          console.log('  ' + c.dim(('provider:' + selected.provider.id + ':' + field.key).padEnd(38)) + ' ' + shown + missing);
        }
        if (selected.provider.note) console.log(c.dim('  ' + selected.provider.note));
      }

      if (bool(ctx.flags, 'expert') && config.unknown.length > 0) {
        console.log(heading(t('cli.heading.undescribed', { count: config.unknown.length }, 'Keys IndieDeck does not describe ({count})')));
        console.log(c.dim('  ' + t('cli.msg.preservedNote', undefined, 'These are preserved exactly as they are on every write.')));
        for (const entry of config.unknown) console.log('  ' + c.dim('[' + entry.section + ']') + ' ' + entry.key + '=' + entry.value);
      } else if (config.unknown.length > 0) {
        console.log(c.dim('\n  ' + t('cli.msg.furtherKeys', { count: config.unknown.length }, '{count} further keys are preserved untouched (--expert to list them)')));
      }
      console.log(c.dim('\n  ' + t('cli.msg.changeHint', undefined, 'change one with: indiedeck config <game> --set xunity.targetLanguage=ko')));
    });
    return 0;
  }

  const plan = planConfigChanges(schema, config, sets, { fontBundles: profile.installedFontBundles });
  const publicPlan = redactConfigPlan(plan);
  const dryRun = bool(ctx.flags, 'dry-run');

  if (!ctx.json) {
    console.log(heading(dryRun ? t('cli.heading.plannedChanges', undefined, 'Planned changes') : t('cli.heading.changes', undefined, 'Changes')));
    for (const change of publicPlan.changes) {
      const from = change.from === '' ? c.dim('(empty)') : change.from;
      const to = change.to === '' ? '(empty)' : change.to;
      console.log('  ' + c.dim('[' + change.section + ']') + ' ' + change.key + ': ' + from + ' ' + c.dim('->') + ' ' + c.bold(to));
    }
    for (const issue of plan.issues) {
      const tone = issue.severity === 'error' ? 'err' : issue.severity === 'warn' ? 'warn' : 'info';
      console.log(bullet(issue.message, tone));
    }
  }

  if (!plan.valid) {
    if (ctx.json) console.log(JSON.stringify({ plan: publicPlan, written: false }, null, 2));
    return 1;
  }
  if (plan.issues.some((i) => i.severity === 'warn') && !bool(ctx.flags, 'yes') && !dryRun) {
    console.log(bullet(c.yellow(t('cli.msg.reRunWithYes', undefined, 'Re-run with --yes to write these anyway, or --dry-run to preview.')), 'warn'));
    return 1;
  }

  const result = await writeGameConfig(profile, config, plan, { dryRun, recoveryHome: defaultDataDir() });
  out(ctx, { plan: publicPlan, result }, () => {
    if (result.recoveryPending) {
      console.log(c.yellow(t('core.paths.interrupted')));
      console.log(t('core.paths.recovery.check') + '  --check-recovery');
      return;
    }
    if (dryRun) {
      console.log(c.dim('\n  ' + t('cli.msg.dryRunUntouched', { path: config.location.path }, 'dry run - {path} was not touched')));
      return;
    }
    console.log('\n  ' + c.green(t('cli.msg.configWritten', { count: result.changed }, '{count} setting(s) written')) + ' -> ' + result.path);
    if (result.backup) console.log(c.dim('  ' + t('cli.msg.backedUp', { path: result.backup }, 'original backed up to {path}')));
  });
  return result.recoveryPending ? 1 : 0;
}
