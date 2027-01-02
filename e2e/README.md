# e2e — Browser Smoke (Playwright)

Browser tests cover rendered interactions, persistence, workers, and selected
canvas/WebGL output. Structural tests own the broad geometry and machine-output
matrices; browser tests exercise the wiring and rendering boundaries they cannot
reach. Feed-colour and GPU/simulation specs include pixel-level checks.

## Quick start

```bash
npm run test:e2e
```

Starts a `vite dev` server on port 1420 (if one isn't running) and
discovers all `e2e/*.spec.ts` files. The fixture auto-navigates to the
app, waits for the canvas, and fails the test on **any** `console.error`
or uncaught page error.

From an isolated worktree, use a different port and an owned server so the
browser cannot silently exercise another checkout:

```bash
PURECUT_E2E_ISOLATED=1 PURECUT_E2E_PORT=1431 npm run test:e2e
```

## CI gate

Pull requests build the `npm run build:e2e` bundle once and run the suite
against it as six shards on separate runners (`--shard=i/6`, #1357). Tests
within a file run in parallel, so a shard is a slice of tests rather than of
files, and a new spec needs no registration. Each shard uses two workers and
one retry. The required `e2e` check passes only when every shard passed and
`scripts/check-e2e-shard-coverage.ts` confirms that the shards together ran
every test in `playwright test --list` exactly once. The JSON report and retry
traces are uploaded on every run; the HTML report is uploaded on failures.

### Quarantine

A flaky test can be taken out of the required check for a limited time by an
entry in `e2e/quarantine.json`. Nothing quarantines a test automatically: a
flake can be a real intermittent bug, so adding an entry is the maintainer's
call, usually from the CI flake digest. Each entry names the test as the digest
does, an owner, the issue tracking the fix and an expiry at most 30 days away:

```json
[
  {
    "test": "e2e/setupPreview.smoke.spec.ts › switches the preview face",
    "owner": "zabooma",
    "issue": 1024,
    "expires": "2027-01-05",
    "reason": "fails the first attempt about once a week"
  }
]
```

The PR check lists and runs the suite with `PURECUT_E2E_QUARANTINE=skip`, so
active entries are neither run nor expected. On its expiry date an entry stops
applying and the test gates PRs again with no edit; renewing it means moving
the date. `e2e-quarantine-nightly.yml` runs the active entries three times each
against the latest `main` and counts passes, flaky passes and failures in its
job summary, the evidence for lifting an entry early. A row of zeros there means
the entry no longer matches a test. `npm run build` validates the file
(`npm run check:e2e-quarantine`); `scripts/e2e-quarantine.ts` holds the policy.
Run the quarantined tests locally with `PURECUT_E2E_QUARANTINE=only npx
playwright test`.

`npm run test:e2e` remains the full local-suite command, on the dev server.

## Scaffolding (read before writing a test)

| File | Role |
|------|------|
| `fixtures.ts` | Playwright `test` extension. Every spec imports `test` / `expect` from **here**, not `@playwright/test`. Provides `app` (booted page + error guard), `ui` (selector module), and the `preferences` option for seeding machine-local localStorage entries before the first load. |
| `selectors.ts` | **Single source of truth** for DOM selectors. Logical name → `Locator`. When the UI moves a class, update it **here** — every spec picks it up. |
| `helpers.ts` | Generic primitives: `seedProject`, `getProject`, `getHoveredFeatureId`, `getPendingMove`, `completePendingMove`, `openRowContextMenu`, `clickMenuItem`, `rowByName`, `featureRowCount`, `assertNoConsoleErrors`. Domain-agnostic. |
| `constructionReferences.helpers.ts` | Canonical two-face fixture and mirrored pointer mapping for #994 construction reference smoke checks. |
| `featureReferences.helpers.ts` | FR-specific helpers (e.g. `seedLinkedProject`). Built on the generic primitives. A new feature area gets its own `<area>.helpers.ts`. |
| `camOperations.helpers.ts` | CAM-specific fixture helpers for operation workflow smoke tests. |
| `gcodeExport.helpers.ts` | Export-dialog fixture: tool + two toolpath-producing operations + bundled GRBL machine selected. |
| `machineLibrary.helpers.ts` | Machine-library fixture: a minimal project with a configurable machine section, a complete stand-in `MachineDefinition`, and an `embeddedMachine` store reader. |
| `tabletFit.ts` | Page-side fit diagnostic for the tablet pass: walks the clipping ancestors even when the surface's own box fits, refuses a surface wider than the scroller that is meant to show it, and refuses a surface still painted past the viewport when the walk ends with no scroller left. Used by `tablet1112.smoke.spec.ts`. |

Current smoke targets:

- `appearance.smoke.spec.ts` — Dark/Light/System switching, persistence, system-media response, project-state isolation, and tablet touch targets.
- `backdropLoad.smoke.spec.ts` — backdrop images on load (#1467): a normal one shows on the canvas and in the Print Design preview; one that is not image data is removed with a message.
- `ellipseRadiusHandle.smoke.spec.ts` — a canned ellipse's two radius handles (issue #1112 w3e-a): a placed, rotated ellipse's X and Y handles are dragged on the canvas one at a time; each drag writes only its own radius in the ellipse's rotated frame, and a single undo restores both.
- `moveSecondClick.smoke.spec.ts` — Move and Copy on the canvas (issue #1621): the second click finishes, Tab types a distance first, and a tap shows the distance without opening the keyboard.
- `featureReferences.smoke.spec.ts` — linked-feature tree badges, context menu wiring, properties grouping, and load round-trip.
- `camOperations.smoke.spec.ts` — feature-row quick operation wiring into CAM operation state.
- `toolbarNames.smoke.spec.ts` — the expanded left toolbar (#1594): expand, collapse and reload, keyboard use, unchanged accessible names and project, edit tools following the selection, names that fit in every locale on desktop and tablet including the menus and rotary tools, and the compact tablet overlay.
- `creationTargets.smoke.spec.ts` — dedicated Line creation target wiring, active drawing badge, and landscape-tablet availability.
- `simulationPlaybackBar.smoke.spec.ts` — the Simulation playback bar (#1441): every control in view on one row at 1100 px, with and without the A axis and with coordinates in the thousands; dragging to each window corner; the Speed and Step popout; no movement while the speed slider moves; 44 px touch controls.
- `sharpSimulation.smoke.spec.ts` — the Sharp view (#1600): heights, through cuts and walls cut on the graphics card match the replay for flat, ball, V-bit and tapered ball cutters; the view sharpens when the camera rests and is never blank while zooming and turning; a new cut and a lost graphics context replace the picture
- `setupPreview.smoke.spec.ts` — setup-aware preview and simulation (#947; one face control since #1112 F3): the three modes work on desktop and tablet (#1406). The toolbar's icon buttons keep their names, tooltips, states and one-row layout in both themes (#1426). Through selected includes hidden earlier cuts but skips disabled and later work. The simulation follows the face in view, cuts Bottom from the top of the flipped stock, and explains earlier cuts on two-sided flat stock behind an info button; mirrored, muted GPU drawing matches Canvas; the GPU renderer keeps a Bottom view; a face switch waits for the new setup's held acquisition before offering playback (through `setupSimulationProbe.ts`, a browser-side render of the real `useSimulationModel`).
- `liveFilters.smoke.spec.ts` — independent Features and Regions filters, fold restoration, bulk scope, Project drafts, Pocket warnings and Tool properties.
- `propertiesFeature.smoke.spec.ts` — one selected feature docked, expanded and narrow: shared, text, region, constrained, locked and Bottom-face shapes keep Shape and Instance whole with warnings above both; name draft continuity and German tablet labels.
- `propertiesLayout.smoke.spec.ts` — preferred and automatic group breaks, mouse and touch draft continuity across expansion, layer split and merge drafts through filtering, and translated tablet controls.
- `propertiesOperations.smoke.spec.ts` — every operation kind docked, expanded and narrow: target and tool beside the cutting groups, collapsed-group summaries, plasma draft continuity and German tablet labels.
- `propertiesPocket.smoke.spec.ts` — Pocket tool and cutting groups, warnings, presets, drafts, scroll buttons and tablet entry settings.
- `propertiesProject.smoke.spec.ts` — Project column order, machine warnings, keyboard navigation and tablet clearance drafts across expansion.
- `propertiesSelection.smoke.spec.ts` — several selected features docked, expanded and narrow: mixed, open, mask, model, grouped and Bottom selections keep shared settings in the second column; compact folders and tree roots; group name and Z draft continuity and German tablet labels.
- `propertiesSettings.smoke.spec.ts` — Grid spacing validation and draft continuity, Origin placement and layer Z0, Backdrop image replacement, filtering and transforms.
- `propertiesTools.smoke.spec.ts` — every tool type docked, expanded and narrow: cutter geometry beside cutting defaults and presets, plasma fields together; number collision and preset draft continuity and German tablet labels.
- `propertiesWorkholding.smoke.spec.ts` — one and several tabs and clamps, a chuck with its range warning and a tailstock docked, expanded and narrow; bulk width draft continuity, the bulk delete count and German tablet labels.
- `shapedStock.smoke.spec.ts` — stock source editing, alignment, layer availability, filtered guidance and legacy paired stock with saved layers in both Properties views, CAM and export warnings (#1404).
- `stockAppearance.smoke.spec.ts` — a new stock colour is drawn in the sketch, 3D view and simulation without generating toolpaths or simulating again; a new thickness does both (#1605).
- `setupCam.smoke.spec.ts` — CAM setup grouping, provisional Bottom Add, explicit cross-face targets, reach, Move/delete confirmation, setup properties and separate G-code/SBP downloads (#946).
- `setupFaces.smoke.spec.ts` — Top / Bottom faces (issue #945): a Top-only project shows only the switch; switching to Bottom, drawing a pocket and dimensioning it from the bottom; the ghost toggle and a ghost that cannot be picked or dragged; the confirmed authoring-face change; keyboard operation of the switch; the 3D Top/Bottom preset following the face; landscape-tablet tap targets.
- `aroundFace.smoke.spec.ts` — the Around face (issue #395 slice D1): no Around segment on a block; a round bar without a rotary machine shows it disabled with its reason; on a rotary bar, the face control's Around entry, the Around tree layer and `AROUND` chip, Top-style Z properties with no Change face row, the CAM "Around operations" section with an Around pocket that generates, the Around export group and program card, Print disabled on Around, and the ghost row naming the around face.
- `gcodeExport.smoke.spec.ts` — Export G-code dialog operation checklist (per-operation entry point, default set, none-selected disabled state) and destination policy (#1081): repeat export, cancel, and a document switch during an in-flight save always request a fresh destination.
- `importGeometry.smoke.spec.ts` — real-user import flow: dialog open/close, button state, file upload via hidden input, SVG/DXF mode selection with classification summary verification (Auto/Paths/Solid regions), real Import button, project-role verification through existing `getProject` seam, and landscape tablet layout. Synthetic inline fixtures only.
- `modelOrientation.smoke.spec.ts` — post-import 3D orientation for imported models (issue #241): real STL import, 90° quick-rotate committing a rigid Z band and a re-projected silhouette, non-deforming lift, and reset to import orientation.
- `findCavities.smoke.spec.ts` — Find pockets and holes (issue #1206): a real STL with one blind pocket is imported, the search is opened from Properties and from the tree context menu, the plate's solid row is listed unchecked above the pocket, checking both draws the solid before the pocket in one folder directly after the model, a second run lists both as already drawn, and one undo removes the shapes and the folder. Also the look from below (slice 4): an STL with a pocket in its top and one in its underside, a Bottom setup made the way the app makes one (the first thing drawn on Bottom), the underside row found as `b-c0` with a Bottom face chip and a dotted preview outline, and adding it draws a feature authored on Bottom with the stock-space span
- `machineLibrary.smoke.spec.ts` — application machine library (issue #403): My Machines persistence across projects and restarts, one-snapshot embedding on selection, the non-blocking update warning (keep vs. explicit update), and library deletion leaving a project's embedded machine usable; plasma kind, validated command editing, raw JSON synchronization, persistence and desktop/tablet coverage (#956).
- `overlapFeatureSelection.smoke.spec.ts` — direct selection for clear outline clicks and interior clicks over stacked shapes (issue #521), picker wiring for coincident-outline clicks, candidate hover/focus previews, non-topmost selection, boxed scroll behavior, next-action dismissal, and landscape-tablet availability.
- `roundStock.smoke.spec.ts` — choosing and sizing bar stock (#392 slice B, #1016 C2): a **rotary** project created in the New project dialog is born as a bar (issue #1046) and the Shape control then offers the type's shapes, swapping Width/Height/Thickness for Diameter/Length/Axis (or Side for a square blank); Dimensions stays together in both Properties views; a diameter/side edit reaches the status bar; an axis change is one undo step; a chuck keeps its Type/Diameter controls on either bar, with the square's corner envelope and true pivot; a plasma project offers only a block, disabled, while a bar it already holds stays offered so it can be converted back; the bar builds its 3D scene.
- `projectType.smoke.spec.ts` — the project type is chosen when the project is created (issue #1046): Rotary creates a round bar or a square blank exactly as typed, on X and Y, in mm and inch; Milling and Plasma keep width × height × thickness; and the Properties panel shows the stored type as read-only text with no picker.
- `flatRoundBarLowerHalf.smoke.spec.ts` — a flat round bar's lower half reaches both simulation viewport mounts (issue #1049): a Rotary round bar on its Top setup shows `data-simulation-lower-half="round-bar"` in the static view and `data-simulation-playback-lower-half="round-bar"` once Play tool mounts the playback scene, while a milling block shows neither.
- `tablet1112.smoke.spec.ts` — the tablet pass over #1126 (issue #1112 rt4-a): every surface that PR added or changed — the Turn/Polygon creation and edit panels, the feature context menu on a canned shape and on an other-face model, the operation's Cuts list, the header face control, the simulation toolbar's fresh-stock info button, chuck properties, and the dashed Turn/Polygon side views on Top — is measured for 44px targets, viewport fit and a tap-only main action at 1180×820, on a **round bar and a square blank**. Portrait 820×1180 asserts the rotate prompt (portrait is refused by design) and that the new panels' layout fits that width. Screenshots go to `work/tablet-shots/` (gitignored).
- `verifyExportedPath.smoke.spec.ts` — the simulation viewport's Verify mode (issue #1269): on the G-code export fixture, each comparison runs only on demand and lists every covered operation with a verdict, the model comparisons colour the stock (`data-verify-overlay`), Internal ↔ Exported verifies both GRBL routes, a finding is selectable, an edit marks the result stale without rerunning, and leaving the mode restores the toolbar; saves `verify-model-internal.png` and `verify-internal-exported.png` to the test output; with a bowl/tray Seeded Circles pocket it shows both posted stock differences and focuses the selected region

## Adding a test

The canonical shape for a new feature-area smoke:

1. **One spec file** per feature area: `e2e/<feature>.smoke.spec.ts`
2. **Import `test` / `expect` from `./fixtures`** (never `@playwright/test`)
3. **All selectors via `ui`** (the `selectors.ts` module)
4. **Seed via `seedProject`** (or an area helper that wraps it)
5. **Drive wiring via real clicks** through helpers (`openRowContextMenu`, `clickMenuItem`)
6. **Assert via the DOM** — never canvas contents, never geometry values
7. **Console-error guard is automatic** (from the fixture — no per-test boilerplate)
8. **State the preference lane when the test needs one.** The worker backend and the GPU toolpath layer are the shipped defaults (#1087). A spec that needs the inline backend or Canvas — pixel reads of the base canvas, Canvas-only instrumentation, the opt-in GPU controls — declares `test.use({ preferences: { 'purecutcnc.toolpathRenderer': 'canvas' } })` or the executor key rather than clicking the UI first. The seed is one-shot, so a preference the test changes and reloads is not overwritten.
8. **Area-specific selectors** that don't yet exist in `selectors.ts` are added there; everything else is handled by the existing scaffolding.

User-facing UI or workflow changes should add or extend an e2e smoke when the
behavior depends on rendered DOM, menu wiring, dialogs, or browser-only boot
paths. If store/unit coverage is enough, call that out in the PR description so
the omission is intentional.

### Worked example — hypothetical "CAM operations" smoke

```ts
// e2e/camOperations.smoke.spec.ts
import { test, expect } from './fixtures'
import { seedProject, rowByName, openRowContextMenu, clickMenuItem } from './helpers'

test('pocket operation appears in context menu', async ({ app, ui }) => {
  await seedProject(app.page, CAM_FIXTURE_JSON)         // defined in camOperations.helpers.ts
  const row = rowByName(app.page, 'Pocket Feature')
  const menu = await openRowContextMenu(app.page, row)
  await expect(ui.contextMenu.item(menu, 'Pocket')).toBeVisible()
  await clickMenuItem(menu, 'Pocket')
  // … assert DOM reacts: operation tree entry, properties panel, etc.
})
```

**That's it.** No harness-internal changes, no duplicate boot/guard logic,
no raw selectors. The fixture + helpers absorb everything.

## Dev server or bundle

`npm run test:e2e` starts the Vite dev server. CI also runs the suite against
the `npm run build:e2e` bundle (`PURECUT_E2E_BUNDLE=1`), which loads pages
much faster and keeps the test seam through `__PC_TEST_SEAM__` (#1357):

```bash
npm run build:e2e
PURECUT_E2E_BUNDLE=1 npx playwright test e2e/viewportViews.smoke.spec.ts
```

A bundle cannot serve source files by path, so a spec loads app modules in
the page with `window.__pcImport('/src/store/projectStore.ts')`, never
`import('/src/…')`. Each path must be listed in `src/e2eSeamModules.ts`;
`src/e2eSeamModules.test.ts` fails otherwise. Rebuild the bundle after
changing app code: it is not watched.

## Tauri boot caveat

The app runs in plain Chromium because `src/platform/index.ts` falls back
to the browser platform when `window.__TAURI_INTERNALS__` is absent. If a
future change adds Tauri IPC calls at boot time that are not guarded by
`isDesktop`, the smoke will break. Fix the guard — don't mock Tauri.

## Explicit non-goals

- No geometry/coordinate/segment-kind assertions (store suites own that).
- No screenshot/pixel diffing; no WebGL canvas-content assertions.
- No Tauri native file-dialog flows — project state is seeded via the
  guarded `window.__pcTest` test seam.

- #994 coverage: `setupFaces.smoke.spec.ts` checks both directions/flip axes, desktop preview/capture, landscape touch, visibility/overlay, edit refusal and measurement-only annotations; `featureDistribution.smoke.spec.ts` checks canvas/tree guide capture, cancellation and Apply/undo; `textLayout.smoke.spec.ts` checks read-only path guides and Apply/undo; `sketchEditSession.smoke.spec.ts` checks foreign reference trim capture and subject refusal. The fixtures preserve authoring faces and guide definitions.
