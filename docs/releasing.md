# Releasing IndieDeck

**Merging a new stable launcher version into `main` can publish it.** Prepare
the version and release notes together. Once CI passes on that push, Actions
can create the annotated tag and publish the tested Windows files as the latest
stable GitHub Release. An ordinary push that keeps the published version runs
CI and skips publication.

For the Korean operator guide, including failed run diagnosis and public asset
verification, see [릴리즈 운영 가이드](release-operations.ko.md).

## 1. Prepare the version

Use Node 22.12 or newer and authenticate the GitHub CLI (`gh`) for read access
to `tjwlstj/indie-deck`. Choose the next stable `X.Y.Z` explicitly and set it in
all four launcher manifests.

- `package.json`
- `packages/core/package.json`
- `packages/cli/package.json`
- `packages/desktop/package.json`

The browser companion is independently versioned. When its version changes,
keep its Chromium and Firefox manifests in `extensions/browser-companion/`
in sync with each other.

Pin each workspace dependency on `@indiedeck/core` to the same version and
update the corresponding entries in `package-lock.json`. Make
`## [X.Y.Z] - YYYY-MM-DD` the newest numbered section in
[CHANGELOG.md](../CHANGELOG.md), directly below `## [Unreleased]`. Include the
release notes as a list with at least one nonempty bullet. Keep exactly one
section for the new version. Check the candidate in a clean checkout.

```powershell
$version = node -p "require('./package.json').version"
$tag = "v$version"
npm run release:check -- $tag
npm run release:plan
npm ci
npm audit --audit-level=moderate
npm run verify
git diff --check
```

[`release:plan`](../scripts/release-gate.mjs) reads release metadata via `gh`
and refs via `git ls-remote`. The preview uses remote `main` as its candidate
SHA, even on a local branch. It makes no tag, draft or release. Review the
result before merging. CI checks the actual pushed SHA again.

| Result | Meaning |
| --- | --- |
| `create` | The candidate is new and needs an annotated tag. |
| `reuse` | A matching annotated tag already points to the current tip of `main`. |
| `published` | The version is already the latest stable release. Publication will be skipped. |

For a Windows rehearsal, also run the desktop and packaging checks.

```powershell
npm run desktop:flow
npm run desktop:history
npm run desktop:keys
npm run dist:win
npm run package:check
```

`npm run dist:win` creates the unpacked application, NSIS installer, portable
executable, blockmap and `latest.yml` under the ignored `release/` directory.
The public files come from the Windows CI build.

For an unpacked development preview, use `npm run pack:win` and inspect its
runtime with `node scripts/check-package.mjs release/win-unpacked/resources/app.asar --runtime-only`.
This opt-in check covers runtime entries and the version only. The full
distribution and updater checks still run in CI.

## 2. Follow the CI run

[CI](../.github/workflows/ci.yml) runs on pushes to `main`, pushes matching
`v*`, pull requests and the weekly schedule. Use the run for the **push to
main** to track normal publication. A successful PR run alone cannot publish.
Forks, scheduled runs, forced pushes and ref deletions cannot publish either.

```powershell
gh run list --repo tjwlstj/indie-deck --workflow ci.yml --branch main --event push --limit 5
$runId = Read-Host 'CI run ID'
npm run release:doctor -- $runId
```

For `npm run release:doctor -- <runid>`, enter the numeric run ID or paste
the Actions run URL. Match the SHA to the actual commit on `main`. Append
`--attempt 1` or another attempt number to inspect an earlier failure.

The `candidate` job validates release metadata before starting the build
matrix. It also checks release eligibility on trusted pushes.

| Environment | Required checks |
| --- | --- |
| Linux and Windows, Node 22 and 24 | Clean install, build, tests, offline registry validation and Electron startup |
| Linux, Node 24 | Dependency audit at moderate severity and a real Chromium browser companion test |
| Windows, Node 24 | Native module tests, Korean and English desktop flows including `desktop:keys`, comparison history and a single Windows distribution build |

The Windows job checks the packaged runtime and updater metadata, the
installer wizard, gaming startup, saved comparisons and security checks in
the packaged app, unpacked and portable launches, and an isolated NSIS
install, launch and uninstall. It verifies checksums for the
same files that will be published. The separate `registry-freshness` job
compares pinned components with upstream releases for information only.
An upstream release does not block publication.

## 3. What the workflow publishes

For an eligible candidate, once the required build matrix passes, CI calls
[release.yml](../.github/workflows/release.yml) through GitHub's
[reusable workflow mechanism](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows).
The separate `publish` job has write access. It downloads the
`windows-release-<SHA>` artifact from that run and verifies these five files
again with `release:assets` without rebuilding.

- `IndieDeck-Setup-X.Y.Z-x64.exe` — per-user NSIS installer and updater target
- `IndieDeck-Setup-X.Y.Z-x64.exe.blockmap` — differential-update metadata
- `IndieDeck-Portable-X.Y.Z-x64.exe` — standalone portable launcher
- `latest.yml` — installed-build update metadata
- `SHA256SUMS.txt` — checksums for all four files above

The job checks that the tested SHA is still the tip of remote `main`. For a
new, unpublished stable version matching the newest changelog section, it
creates or reuses the [annotated tag](https://docs.github.com/en/rest/git/tags)
`vX.Y.Z` and uploads all five files to a draft. It compares the names, sizes
and [SHA-256 digests reported by GitHub](https://docs.github.com/en/rest/releases/assets)
with the verified files. It rechecks the SHA, tag and draft identity before
[publishing the draft as latest](https://docs.github.com/en/rest/releases/releases).
It then reads the latest release and verifies its identity and five assets.
Publication continues in the same run. A tag push made with the repository's
[`GITHUB_TOKEN` does not trigger another push workflow](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).

## 4. Recover interrupted publication

- If `main` moved, inspect the CI run for its new tip. Do not publish artifacts
  from a superseded SHA.
- If a draft or prerelease already exists for the version, publication stops. Check its tag,
  SHA, assets and the failed run. Resolve the unpublished draft conflict with
  the release owner before retrying. Retrying alone cannot clear a conflict.
- A separately pushed `vX.Y.Z` tag is a recovery path. It must be annotated,
  match the launcher version and point to the **current** remote `main` SHA.
  The tag push must pass the same CI checks. A lightweight tag or a tag on an
  older ancestor cannot publish.
- If the final check of the latest release fails, inspect the public release
  before retrying. The publish step may already have succeeded.
- For an already public version, keep the tag and release intact. Ship fixes
  under a new patch version.

Use the [public asset checklist](release-operations.ko.md#공개-파일-검증)
to check the downloaded files against `SHA256SUMS.txt` and `latest.yml`.

## Signing status

The current Windows packages are unsigned. That is acceptable for the initial
public build but may cause Windows SmartScreen to report an unknown publisher.
Checksums prove byte identity, not publisher identity. When a Windows signing
certificate is available, configure it through encrypted GitHub Actions secrets
and keep the certificate and password out of the repository.

## Updater verification boundary

Only supported installed Windows NSIS builds invoke the native updater. About
eight seconds after startup, IndieDeck checks the stable GitHub Releases channel
only if its update snapshot is still idle, so the timer cannot replace a manual
check or download the user already started. It does not download:
`autoDownload`, `autoInstallOnAppQuit`, prereleases and downgrades are disabled.
In **Settings → Launcher updates**, the user may check again, explicitly
download with visible progress, and confirm **Restart and install** only after
the selected version is fully downloaded.

That confirmation reserves a main-process restart gate before native quit. It
is refused while a queued or active game-file mutation exists and while Windows
is logging off or shutting down; the reservation rejects new mutations until
quit. A synchronous or asynchronous installer-launch failure releases the gate,
keeps the verified download available and permits an explicit retry. The updater
uses `quitAndInstall(false, true)` with `autoRunAppAfterInstall = true`: the
assisted NSIS wizard is visible, and the app is configured to relaunch after the
wizard finishes. Do not describe this as silent, unattended, automatic-on-exit
or guaranteed without completing the wizard.

Update state is owned by main and carries a monotonic sequence. The renderer
subscribes before requesting the current snapshot, so checking, progress,
downloaded and retry states recover across a renderer reload in the same app
process. This is not persistence across an app or OS restart. The renderer can
request fixed check/download/install actions but cannot supply a feed URL,
release URL or executable path.

Mode admission is explicit. `PORTABLE_EXECUTABLE_DIR` selects `portable`;
an unpackaged source run (`app.isPackaged === false`) selects `development`;
policy disablement, a non-Windows package or missing packaged `app-update.yml`
selects `disabled`; every remaining supported Windows package is `installed`.
An electron-builder `win-unpacked` directory is still a packaged layout, so it
must be classified by that metadata rather than by the word “unpacked”.
Portable, development and disabled modes never invoke native update actions;
their settings card opens the fixed official latest-release page for manual
replacement. Installed mode alone uses `latest.yml`.

There are three distinct evidence lanes:

1. `launcher-updates.test.ts` and `launcher-update-renderer.test.ts` use a mocked
   native updater to verify the controller, progress, retry, shutdown/busy gates,
   IPC-facing snapshots and renderer reload ordering without network access.
   The Korean and English `desktop:flow` runs additionally boot an installed-
   layout harness with mocked native check/download/install methods and drive the
   actual Electron main/preload/renderer events. They verify explicit download,
   progress, reload recovery, config-write busy rejection, asynchronous native
   failure recovery, retry and the post-reservation mutation gate; they do not
   start native NSIS.
2. `npm run package:check` and the release workflow verify the real packaged
   updater configuration, NSIS installer, blockmap, `latest.yml`, filenames and
   hashes. Release smoke runs with updates disabled, so it does not download or
   install from GitHub.
3. Only the following public-feed exercise proves one specific real `N → N+1`
   pair. Passing lanes 1 and 2 is necessary but is not a substitute for lane 3.

For every release after 0.1.0, keep the previous installed version and exercise
this end-to-end check before calling the updater proven for that pair:

1. Install version `N` and add a harmless test library root.
2. Publish stable version `N+1` with `latest.yml`, installer and blockmap.
3. Launch `N`, wait for the delayed check, and verify it reports `N+1` without
   starting a download.
4. In Settings, explicitly download `N+1`; verify progress, downloaded state and
   renderer-reload recovery.
5. Start a harmless game-file operation and verify restart/install remains
   unavailable until that operation reaches a terminal state.
6. Confirm restart/install, complete the visible assisted NSIS wizard, and verify
   IndieDeck relaunches as `N+1` with the test library data retained.
7. Record the exact pair, artifacts and result in the release notes.

Publishing 0.1.3 cannot by itself prove the new flow: a public
`0.1.2 → 0.1.3` update runs 0.1.2's older updater, while the new 0.1.3 UI has no
newer stable target to download. Until a controlled equivalent or a later public
`0.1.3 → N+1` pair is exercised, record the new public-feed flow as unverified.

Pre-releases are not the default update channel. Do not use one as proof of the
stable updater path without explicitly configuring and documenting a separate
channel.
