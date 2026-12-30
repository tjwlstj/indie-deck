# Roadmap

IndieDeck identifies a game's engine and runtime, selects compatible loaders
and translators, and manages configuration and local installations.

The [translation integration plan (Korean)](translation-development-plan.ko.md)
tracks v0.1.34, its verification criteria and follow-up research.
Its P0–P3 milestones apply to that track only.

The 2026-11-02 research and implementation proposal is in
[store-install-update-plan.md](store-install-update-plan.md). As of v0.1.29,
IndieDeck manages full ZIP installations, opens official store and client
links, and imports reviewed product links and artwork. Store entitlement
checks, additional installation formats and save migration remain open.

```
Game → Engine → Runtime → Compatibility → Translation → Mods → Config → Health → Launch
```

Everything below is ordered so that each layer can be built on a foundation that
is already safe.

---

## P0 — Safety  ✅ done

The foundation: nothing else matters if installing can lose data.

- [x] **Transactional writes.** Every write is a `create` or a `modify`; the
      latter backs up the displaced original first. `rollback()` undoes a failed
      install completely.
- [x] **`plugins.js` is patched, never owned.** Removing an RPG Maker plugin
      restores the game's own registry file byte for byte. *(This fixed a real
      data-loss bug in the pre-release implementation.)*
- [x] **Mod overwrite is reversible.** A mod landing on an existing file backs it
      up; uninstall restores it instead of deleting it.
- [x] **Hand edits are respected.** Uninstall leaves a file alone when its hash
      no longer matches what IndieDeck wrote.
- [x] **Receipt schema v2** with typed entries, and v1 receipts still migrate.
- [x] **Download integrity.** Streamed to disk, hashed while streaming, pinned
      checksums compared, truncated or mismatched transfers discarded.
- [x] **IPC trust boundary.** The renderer addresses games and plans by opaque
      id; the main process resolves them against its own tables.

## P0.5 — Distribution

Windows users can install or run the launcher without git or Node. Distribution
remains deliberately small while the application is pre-1.0.

- [x] Windows per-user NSIS installer and single-file portable executable via
      `electron-builder`
- [x] Release CI: tag → version check → build → test → audit → package →
      packaged-app smoke test → checksum → GitHub Release
- [x] Installed-app self-update UI through the stable GitHub Releases channel.
      Startup checks only after eight seconds while state is still idle; check,
      download and confirmed restart/install remain separate user actions, and
      automatic download and install-on-exit are disabled. Main-owned sequence
      snapshots recover a renderer reload. Pending game-file writes and Windows
      shutdown block the assisted NSIS restart, while installer-launch failure
      releases the gate for retry. Portable, source-development and
      updater-disabled preview modes open the fixed latest-release page for
      manual replacement.
- [ ] Exercise and record the new UI against a real public `0.1.3 → N+1` pair.
      Mocked controller/renderer coverage and real packaged installer/feed
      metadata are verified, but a public `0.1.2 → 0.1.3` update uses the older
      0.1.2 client and does not prove the new flow.
- [ ] In-app registry update check (the data ages faster than the code)

## P1 — Config Manager  ✅ done

The feature that removes the last hand-editing step. How it works:
[config-manager.md](config-manager.md).

- [x] Round-trip INI editing that preserves comments, key order, line endings
- [x] **Versioned config schema** — semantic ids (`xunity.targetLanguage`) mapped
      to `(section, key)` per translator version range, so the form is not
      pinned to one version's INI layout
- [x] Translator version detection: receipt → assembly → Migrations tag →
      unknown, each carrying its own confidence
- [x] Compatibility mode when the version is unknown: newest layout, clearly
      flagged as assumed
- [x] Basic GUI: engine, source/target language, fallback, credentials
- [x] Provider manifests with auth fields and, where genuinely known, language
      capability — so ezTrans with an English source warns instead of silently
      translating nothing
- [x] Advanced categories, expert view listing every undescribed key
- [x] Unknown keys preserved verbatim; plan + diff before save; automatic backup
- [x] Credentials redacted on read, in diffs and in logs
- [x] Windows DeepL key library with OS encryption, user-selected import,
      default key and reviewed per-game application. Direct XUnity settings
      and their backups can still contain plaintext.
- [ ] Schemas for BepInEx, MelonLoader and UE4SS configs (the engine is already
      translator-agnostic - these are data files, not code)

## P1 — Localisation  ✅ done

- [x] Message catalogue in `locales/`, English as the fallback rather than a
      requirement
- [x] Korean for the launcher chrome, core findings, audit messages, install
      steps, config labels and the CLI
- [x] Messages carry key + params, so a language switch re-renders without
      re-resolving
- [x] Registry text overridden per locale instead of duplicated
- [x] Language picker in the launcher, `--locale` in the CLI, system detection
- [x] `auditCatalogs()` and a test that Korean has no gaps
- [ ] Japanese and Chinese catalogues (the mechanism is done; these are data)

## P1.5 — Structure  ✅ done

Cleanups that make the layers above cheaper to add to.

- [x] Renderer split into modules; a launcher panel is one `SECTIONS` entry
- [x] CLI command table: help and dispatch render from one array
- [x] `registry check` rejects misspelled rule predicates, unknown probe ids,
      engine↔translator disagreements and unusable mod layouts
- [x] `modLayout` typed on `LoaderDef`; `Registry.configSchemas` typed honestly
- [x] Mod registry-file *format* separated from the disable *strategy*, which
      fixes the UE4SS host
- [x] `isNativeLoader()` replaces four duplicated hardcoded lists
- [x] Dead exports removed
- [ ] Split `packages/cli/src/commands.ts` by group
- [x] Shared test fixtures module

## P1.6 — Installation and recovery UX

The detailed contract and remaining acceptance criteria live in
[launcher-ux-guide.md](launcher-ux-guide.md).

- [x] Disk-evidenced translator health, variants, versions and receipt drift
- [x] Settings view and sticky Play / Open folder actions
- [x] Structured install progress, current-asset loading bar and collapsible logs
- [x] Operation handshake, renderer-reload snapshots and acknowledged outcomes
- [x] Targeted post-install/removal refresh with persisted library revisions
- [x] Selection/revision guards and redacted config in the same post-state
- [x] Preserve changed modified/snapshot files and unresolved removal receipts
- [x] Offline Electron flow checks in Korean and English
- [x] Optional Unity TMP font recommendation and standalone fallback installation,
      with original translator receipt preservation and ordered removal
- [x] **CURRENT: local MTool handoff** for RPG Maker MV/MZ and RGSS, Wolf RPG,
      Ren'Py and KiriKiri: default
      `D:\MTool` probe, system-picked folder or explicit disconnect, game-path
      argument/open-only/manual fallback and targeted refresh. This does not
      install, update or own MTool or its external game changes. Actual translation
      remains a per-game manual verification.
- [x] XUnity cleanup and reinstall with preview, retained backups, original
      receipt baselines and rollback on failure within the running process
- [x] Review compatible installed BepInEx and MelonLoader targets for ambiguous
      mixed installs, with per-loader shared file checks and backup verification.
- [x] Review conflicting files before replacing them after cleanup of a manual
      install. Include a compatible TMP font or retry the font separately.
- [x] Open the detected XUnity translation folder or reveal the generated file
      in Explorer, with a recheck after the game creates new output.
- [x] Classic ZIP game recognition and side-by-side version import with source hashes,
      optional labels and automatic library registration; 7z/RAR recognition only
- [ ] General maintenance across loaders/patchers and durable original-baseline chains
- [ ] Durable translator file-transaction journal and app/OS crash recovery
- [ ] General loader/patcher replacement and unknown-payload duplicate consolidation
- [ ] Per-game font rendering verification and measured translator success history
- [ ] Strict damaged-index reconstruction and incremental evidence hash cache
- [ ] Real-game translator runtime and interrupted-install acceptance tests
- [ ] Verify local MTool automatic game selection and actual translation with
      representative real games; documented argument support is not runtime proof

## P1.7 — Downloaded games and store handoffs

- [x] Research local packages versus official-client/API ownership and map the
      existing ZIP/import/queue/receipt implementation to the required work
- [x] Stable product/release/installation records and active-version selection;
      first install is active, later linked copies require explicit activation
- [x] Durable managed-ZIP install journal, including publish/register failure
      recovery; translator transactions retain their separate process-local scope
- [x] Full ZIP installation in a new directory, retaining prior versions and
      original archives; product association requires an explicit user choice
- [ ] Save/config migration previews and fresh translator plans for a new build
- [ ] Selected download-folder candidates and validated archive-format expansion
- [x] Fixed official store/login/library pages in the default browser and selected
      official-client protocol handoffs; login/ownership/completion stay unverified
- [x] Browser Companion product-link export, optional artwork preview and reviewed
      connections to games or managed products. Authentication stays in the browser.
- [ ] Observe official-client/installer completion and reconcile external updates
- [ ] Optional itch.io butlerd provider after pinned API, binary and auth validation
- [ ] Native Messaging host with per-browser extension identities and lifecycle tests

Site evidence, unresolved DLsite verification, proposed files/IPC and acceptance
criteria are recorded in [the implementation plan](store-install-update-plan.md).
Browser/OAuth research and the current connection scope are recorded in
[browser/store integration](browser-store-integration.md).

## P1 — Game sessions

- [ ] `beforeLaunch` → compatibility check → launch → `afterLaunch`
- [x] Track starting and running child processes launched by IndieDeck and
      prevent duplicate launches. Tracking ends when that child exits, even
      if it hands off to another process.
- [ ] Playtime and last-played history
- [ ] Save backup around a session
- [ ] Post-exit health audit

## P2 — Mods

- [x] Resolve single toggles by loader and reviewed file, reject ambiguous targets and show inactive GDWeave folders (v0.1.34 source)
- [x] Record and compare [local mod profiles](mod-profiles.ko.md) per game, including missing loaders and changed installation evidence (v0.1.34 source)
- [x] Require an explicit installation host when several are present and check loose files and ZIP outputs against prior installation records (v0.1.34 source)
- [x] Check GDWeave and BepInEx 5 declarations for the current setup and a read-only estimate of saved switches, including missing requirements, cycles and conflicts (v0.1.34 source)
- [x] Keep disabled BepInEx 5 folders out of recursive plugin discovery (v0.1.34 source)
- [x] Preview switches for verified installations and recompute dependencies after excluding other files (v0.1.34 source)
- [x] Apply reviewed mod switches with approval, recover interrupted moves and track inactive files during removal (v0.1.34 source)
- [x] Recover earlier deletions on errors within a single create-only mod receipt and identify unresolved paths in the desktop and CLI (v0.1.34 source)
- [x] Extend removal recovery to mixed create and overwrite records with verified original backups (v0.1.34 source)
- [x] Identify leftover mod removal copies after interruption in a read-only review, without guessing their destination (v0.1.34 source)
- [x] Record active and disabled mod locations and distinguish interrupted removal from pending cleanup on restart (v0.1.34 source)
- [x] Preview single-record recovery in the CLI and desktop, checking the removal owner, previous slots and conflicts (v0.1.34 source)
- [x] Confirm and resume cleanup of verified copies without changing mod files for untouched or completed removals (v0.1.34 source)
- [x] Restore added files to vacant active or disabled slots after approval, including interruption and separate cleanup (v0.1.34 source)
- [x] Restore a mixed receipt after a restart, verify original backups, resume disabled-file recovery and retire only empty temporary folders after explicit approval (v0.1.34 source)
- [x] Review all selected mod receipts before removing the first one. Show completed, blocked and untouched items separately in the desktop and CLI.
- [x] Recheck pending operations and receipt identity across mods, fonts, loaders and translators. Keep unresolved components out of the completed count and show partial file changes.
- [x] Predict removal of a verified font overlay before its translator. Verify displaced originals during installation and reuse that evidence on removal retries.
- [x] Recheck pending operations during XUnity cleanup, reinstall, fresh installs and font setup. Roll back verified files and receipts together, leaving conflicting files for manual review.
- [x] Check for competing writers during XUnity settings saves, individual mod changes and profile switches. Review interrupted switches before removals, then settings. Test a live writer, paired interruptions and identical replacement files in isolated fixtures.
- [x] Exercise two competing mod installers across independent processes. Reserve shared mod targets through rollback, verify loose DLL publication and distinguish a preflight hold from partial recovery in the desktop UI.
- [x] Review interrupted replacements of existing loose BepInEx and MelonLoader DLLs on both clients. Check an independent launcher record, file identities and hashes before closing the review, creating a missing receipt or restoring a scanned original. Leave unverified and empty receipts intact (v0.1.34 source).
- [x] Publish complete receipts for existing loose DLL replacements without overwriting another receipt. Recover only a proven pair of names after interruption. Verify normal removal for both loaders and keep older unverified files intact (v0.1.34 source).
- [x] Review interrupted first installs of a single BepInEx or MelonLoader DLL. Keep unknown files, distinguish temporary DLL and receipt names, then confirm ordinary removal (v0.1.34 source).
- [ ] Protect the game's installation notice and launcher record during interrupted writes. Keep unverified or busy records intact and bound the scope of a hold.
- [ ] Plan recovery for ZIPs that contain multiple files, including mixed replacements and new files.
- [ ] Mod manifest (id, version, loader, source, hash, dependencies, conflicts)
- [ ] Dependency and conflict resolution
- [ ] Mod update checks
- [ ] **Profiles** — one game, several named setups (Vanilla / Korean / Modded),
      each bundling translator + config + loader + mod set

## P2 — Library

- [x] Local and manual covers, Steam artwork lookup and experimental GOG search
- [x] Persistent favourites, sorting, duplicate filters and purchase-store labels
- [x] Prioritised discovery with a per-drive budget and in-session resume
- [ ] Generalised store metadata and product identity
- [ ] Custom tags and recently played games

## P2 — Key library follow-up

See [DeepL keys and Windows Hello review](deepl-library.ko.md) for scope and tests.

- [ ] Optional Windows Hello verification on sensitive actions. Check availability,
      bind a native prompt to the owner window and cancel on any unverified result.
      Test packaged builds on supported Windows 11 devices and document Windows 10 limits.
- [ ] Opt-in DeepL authentication and usage checks with separate account/key limits.
- [ ] Explicit game associations, per-game conflict previews, reviewed rotation
      and optional first-install application. Never scan games for credentials on startup.

## P2 — Translation Broker

A local endpoint that XUnity's `CustomTranslate` points at, so IndieDeck owns the
provider instead of the game's config file.

- [x] Preview and explicitly check an existing loopback Ollama or llama.cpp service from Settings and the CLI (diagnostics only, v0.1.34 source)
- [x] [Optional launch of an installed server](managed-service.ko.md) with desktop approval, file checks, cancellation and same-session child verification before stop. The CLI only previews the launch (v0.1.34 source).
- [ ] localhost broker speaking the `CustomTranslate` protocol
- [ ] Provider abstraction (Google, DeepL, Azure, OpenAI, Ollama, local models)
- [ ] Credentials never leave IndieDeck — the game config holds a localhost URL
- [x] Offline per-game translation memory keyed by exact text, languages, provider, model and glossary, shared by CLI and desktop (v0.1.34 source)
- [x] Per-game glossary with literal term matches and a preview of affected translations (v0.1.34 source)
- [ ] Connect the broker to each game's memory and glossary with explicit consent for text transmission
- [ ] Per-game metering and spending limits, opt-in fallback routing,
      broker startup/shutdown lifecycle and protected local client sessions

## P3

- [x] [External OCR tools](ocr-tools.ko.md) with per-game links for MORT and LunaTranslator, manual setup, a launch review and same-session stop. Recognition stays in the external app (v0.1.34 source).
- [ ] Local LLM translation with dialogue context
- [x] Fullscreen gaming mode with keyboard and standard gamepad navigation
- [ ] Themes

---

## Deliberately out of scope

Checkout/payment processing, being a game store, emulator frontends and hosting
mods remain outside this roadmap. P1.7 separates managed local installations
from external store downloads, ownership and client-side installation status.

## Principles these follow

1. Protect the game's original files.
2. Every change is reversible.
3. Do not trust the renderer.
4. Verify what you download.
5. Never guess a version and then act on the guess.
6. Preserve config values you do not understand.
7. Remove the need to hand-edit INI files.
8. Simple by default, complete when asked.
9. Show the evidence and the confidence behind every compatibility claim.
