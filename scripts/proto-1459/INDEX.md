# P2 simulation benchmark (#1459)

This standalone WebGL2 experiment measures the cost of regenerating a patch of
flat stock from every move whose swept XY bounds overlap it. The application
never imports this code. Run from the repository root on the M1 Max with the
four-operation guitar fixture from #1459. Use an empty local output directory
for a new measurement. Leave the browser in front and run one at a time.

```sh
mkdir -p work/p2
shasum -a 256 work/lp-carved-top-outside-route-issue.camj
node --import tsx scripts/proto-1459/dumpMoves.ts work/lp-carved-top-outside-route-issue.camj work/p2/guitar
node --import tsx scripts/proto-1459/prepare.ts
node scripts/proto-1459/run.mjs chrome
node scripts/proto-1459/run.mjs safari
node scripts/proto-1459/report.mjs
```

- `dumpMoves.ts` adapts the P1 exporter at c574f3b3. Check the input SHA-256
  against `7cd4d57cf060338ea934da49c8ec49ab1841e5552c3ad46e0472a55df6adba9d`.
  Use the first setup's Visible operations. Keep the fixture and intermediate
  move, grid and index files local.
- `prepare.ts` replays original double-precision moves through the CPU kernel
  on the 1320 × 990 grid and independently on continuous 512 × 256 fine crops.
  A separate bounding-box scan selects the busiest full 32 × 32 cell patch
  and the patch with most ball moves on a grid anchored at the origin.
  The rim uses P1's nearest thin through-cut edge to (10, 2.5) inches.
  Tile origins in the report are coarse cell indices. Multiply by 20/1320
  inches. Fine texels have one eighth of that pitch. The control includes a
  groove between coarse rows of samples, a thin tab and a slot across a seam.
- `run.mjs` bundles the bench and serves inputs on a random loopback path.
  It opens installed Chrome via Playwright or a Safari tab via macOS. Append
  `--check` for one validation pass. Check renderer evidence and exclude
  software runs. Record the OS, power mode and exact browser builds separately.
- `stamp.ts` draws one conservative quad per indexed move into a D24 target.
  The fragment shader calls the production cutter function. For comparison
  it also evaluates the production winner lookup at the same sample positions,
  independent of viewport zoom and rasterized wall geometry.
- `bench.ts` compares each texel before timing. Allow 32 float32 spacings at
  20 inches for coordinate and cutter arithmetic plus one D24 step over the
  0.75-inch height. This is a fixture-specific error budget. Count exact
  zero versus positive height separately, even inside tolerance. PNG panels
  show height, then absolute errors on a log scale from 1e-8 inch to the
  budget. Red exceeds tolerance and magenta marks a through-cut disagreement.
- `report.mjs` checks completion, accuracy and sample counts. It writes
  `work/p2/results/report.json` with raw samples and nearest-rank summaries.
  Measurements are in milliseconds. Four warmups precede 34 samples per
  case on each of three page loads. Each draw clears the target with the
  index and move table resident. A cover draws 64 distinct fine targets over
  the original coarse area with one completion fence. Adjacent tiles and the
  synthetic control are accuracy checks only.

Use elapsed time through the GPU fence for the 16.7 ms review target on the
busiest single fine tile. This includes scheduling and excludes readback.
Submission can round to zero. GPU queries are optional. Discard disjoint
results and retain impossible durations exceeding the fence interval by
more than 0.1 ms only as `invalidGpu` diagnostics. Byte counts are buffer
and texture payloads with four bytes reserved per D24 texel. They exclude
driver overhead. The first control includes initial shader setup. The guitar
setup can reuse browser shader caches. No timing threshold runs in CI.
