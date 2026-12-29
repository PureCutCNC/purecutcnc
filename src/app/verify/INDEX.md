# INDEX — src/app/verify/

The simulation viewport's **Verify** mode (issue #1269, slice 3 of #1267):
compare the model, the internal toolpath and the exported program for the
visible operations of the simulated setup up to the selected one. Runs only on
demand and is never recomputed by itself: a project edit clears the result
from view (undo brings it back); another comparison, operation, detail or
tolerance marks it out of date.

## Files

- `verifyRequest.ts` — the three comparisons (`VERIFY_COMPARISONS`), the run
  request snapshot (project object, setup, comparison, operation, detail,
  vertical tolerance — null for the default), the
  staleness rule (`projectEdited` before `requestChanged`), and the operations
  a run covers (`verifyOperations`: visible operations up to the selection,
  plus the selection itself when hidden but enabled and tooled). On a layer or when
  earlier setups have enabled, tooled cuts on this blank, a selection also
  includes hidden earlier cuts. Empty and later setups do not change coverage.
  Previous setups seed the grid with internal or posted paths for the
  corresponding comparison (#1406).
- `verifyRequest.test.ts` — comparison list, covered operations, staleness.
- `verifyRun.ts` — one run, including separate layer support warnings for the replayed cuts. Model ↔ Internal replays the generated paths and
  calls `verifyAgainstModel`; Model ↔ Exported posts each operation with the
  project's machine through `verifyExportedOperation` and replays
  `motion.moves` (`exportedReplayItem`); Internal ↔ Exported reports the
  parity verdict and deviations per operation (locations turned into the
  setup frame) and replays the internal paths into the model check's grid
  (`modelVerificationGridOptions`) for the markers to sit on. For flat setups
  covering a bowl/tray or point-cutting roundover cut it also includes the paired stock comparison.
  Yields between operations and passes `signal` / `yieldNow` through to `verifyAgainstModelChunked` and `analyzeVerifyCutterContactChunked` so model comparisons and contact checks yield and return `null` on cancellation (#1355, #1481). Every covered operation is reported; a missing
  path, a missing tool, a refused or unreadable program, or a run-level reason
  (no model, Around setup, no machine…) reads `unverified` with structured
  reason codes. The overlay's cell codes are the model classes plus
  `VERIFY_CELL_UNVERIFIED` for cells last cut by an unverified operation,
  and `VERIFY_CELL_TIP_RUBBING` (drawn via `activeVerifyCellCodes` only while
  a `tipRubbing` advice finding is selected; #1481).
  `VerifyFindingTier` (`'deviation' | 'advice'`) and `isDeviationFindingKind`
  keep advice items from flipping a clean run to `deviation` (#1479, #1481),
  and advice is appended after gouges and leftovers. `heavyCut` advice (#1479)
  is listed under the operation that makes the cut, earlier ones included, and
  tints its cells (`VERIFY_CELL_HEAVY_CUT`) while selected; `heavyCutUnjudged`
  marks an operation the grid is too coarse to judge.
  The model comparisons group part findings on the selected (last covered)
  operation — the stock after it is what they describe — each naming the
  operation that last cut there; `modelFindings` drops regions under
  `VERIFY_MIN_REGION_CELLS` and collapses intended leftover (a finish's
  scallops) to one finding per responsible operation. Earlier operations get
  no model verdict of their own: they read `included` (or `unverified`). Untouched exterior stock after Flat-bottom V-carve is reported separately.
- `verifyHeavyCut.ts` — turns the replay's heavy cuts into advice findings and
  their overlay cells (#1479).
- `verifyStock.ts` — paired, cancellable replay for Internal ↔ Exported with a
  bowl/tray or point-cutting roundover cut (#1361, #1365). Compares cumulative cell-centre heights on matching
  grids and assigns connected above-tolerance regions to the last cut that
  lowered the deeper side. Adds stock overlay codes and region findings.
- `pointRoundover.test.ts` — analytic roundover, Direct guide, playback, posted stock and Verify results, and project and library round trips (#1365).
- `bowlTrayVerifyRun.test.ts` — posted safe approach, bowl/tray strategy matrix,
  and signed stock findings, including units, Bottom setup, unavailable runs,
  cumulative cut attribution and cancellation (#1358, #1361).
- `verifyRun.test.ts` — a real block-and-pocket run of each comparison with
  the bundled GRBL definition: corners read unintended, the missing path is
  listed unverified, the GRBL program verifies against its toolpath, no
  machine / no model are refused with every operation still listed, and a
  cancelled run resolves null; `modelFindings` drops tiny regions and merges
  intended leftover.
- `useVerifyModel.ts` — the React state App hands to `SimulationViewport`:
  mode on/off, comparison, tolerance, run status and progress, the result, its
  staleness and scope. Acquires paths through the simulation's
  `requestToolpath`; the machine is `getActiveMachineDefinition(project)`, the
  Export dialog's own resolution.
- `useVerifyModel.test.ts` — the real hook in a linkedom root: nothing runs on
  mount or on entering the mode, an edit or another comparison marks the result
  stale without a rerun, and leaving the mode cancels a run in progress.
- `INDEX.md` — this file.
