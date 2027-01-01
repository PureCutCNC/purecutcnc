---
status: current
authoritative-for: GPU heightfield simulation rendering and playback update design
last-verified: 2026-12-09
---

# Simulation GPU Heightfield Design

## Purpose

Simulation keeps material-removal state in a CPU height grid and renders that
state through a GPU heightfield. Playback updates texture regions instead of
rebuilding a full JavaScript mesh after every move.

The shipped implementation plan and playback experiments are preserved in
[`archive/SIMULATION_GPU_HEIGHTFIELD_Plan.md`](archive/SIMULATION_GPU_HEIGHTFIELD_Plan.md).

## Responsibilities

- The CPU grid is the canonical simulation state and owns removal math.
- Playback reports the dirty grid region changed by applied moves.
- A texture mirrors height values for rendering.
- An instanced row template supplies an independent flat top quad for each
  heightfield cell; boundary walls and the underside use the same texture.
- The shader places each top at its own cell height and derives lighting
  normals from neighboring height samples. Cut-through cells discard their
  top quad. Adjacent tops cannot share corners because a one-cell-wide tab
  would otherwise slope down into a removed neighbor and look like a hole.
- Boundary slope smoothing keeps every wall next to a cut-through cell. A tab
  can form a descending stock-to-tab-to-cut sequence whose outer step must
  still render as a wall.
- One shared step/slope predicate decides which mesh shades an edge: the surface
  sheet takes a lighting gradient only across a slope, and the wall mesh lights
  the steps it leaves flat. A step is classified by whether it continues the
  gradient beyond it, so a V-flank or ball roundover still shades smoothly while
  a tab's 17 mm drop stays a wall. Both meshes asking the same predicate is what
  keeps "wall drawn" and "top stays flat" from drifting apart — when they
  disagreed, the surface painted the riser's normal onto the flat top beside it
  as a dark band across the tab (issue #829).
- A height change at or below half a cell is always a slope. The Detail slider
  sets cells along the stock's long axis, so on large stock a ball finish is
  sampled with only two or three cells per pass; its gradient then reverses at
  nearly every edge, nothing "continues" it, and the finished surface used to
  render as flat squares outlined by wall-lit risers (issue #939). A real step
  at or below half a cell cannot be told from a scallop, so it gets the same
  treatment: a pocket that shallow, or a tab within half a cell of the part's
  top, keeps its riser but loses its crisp wall lighting. A cut-through rim is
  still a wall however thin the skin beside it, and a cut-through cell beyond
  an edge is never counted as a gradient that edge continues.
- The surface normal is interpolated, not one per cell. Along an axis it blends
  the height change across the cell's two edges by position; across the axis it
  blends the three neighboring lines. The lighting is therefore continuous over
  cell borders. Step edges contribute nothing and hide the cells beyond them, so
  a flat top stays flat up to its rim. Only the cell's own four edges get the
  full predicate; the rest of the stencil is used where it is shallow and
  otherwise repeats the cell's own edge, which keeps the per-fragment cost near
  that of the single-normal shader it replaced.
- When a cell is smaller than a pixel the stencil widens along each axis (four
  edges under a tent weight), so scallops narrower than a pixel average out
  instead of aliasing into moiré.
- The wall mesh draws the small risers inside a slope as well, lit with the
  surface's own normal code. Collapsing them leaves a slit between two flat
  tops that shows the stock underside; lighting them as walls draws the cell
  grid.
- Walls follow the cut outline, not only cell edges (issue #973). A cell's
  height cannot say where between two cell centres the cut ended, so the flat
  replay kernel records it while it stamps: for the lines from a cell's centre
  to its east and south neighbours' centres, where the tool's swept boundary
  crossed and which way it faced (`edgeCrossings.ts`; 4 bytes per cell in
  `grid.edgeCrossings`, beside `topZ`, whose layout is unchanged). A static
  replay (Selected, Visible, the playback base) records them once the heights
  are final: only cells that end on an outline are searched, and each move
  visits only the outline cells in its reach, through a 16-cell tile index
  (`CrossingFinalizer`). Recording them while cutting instead spends most of
  its searches at each move's leading edge on neighbours the next move cuts
  anyway, which made the static build ~50 % slower. Playback (Play tool)
  records them as it cuts, for cells near the rim of a move's reach or where a
  ball or V-bit reaches the stock bottom. Either way only edges the shared step
  test could call a wall are searched.
  Beside a through cut the crossing is where the tool leaves the stock bottom;
  between two floors, halfway up the rise. A move that lowers a cell replaces
  its crossings; one that only matches the depth keeps whichever reaches
  further (the union of the cuts).
- Corners are placed by dual contouring. A GPU pass solves each grid corner
  once per height change: the least-squares point on the boundary lines through
  the crossings of the walls that leave it, pulled weakly toward the corner,
  kept within half a cell (if the lines meet outside that square, the
  crossings' average). Curves come out as curves (a stamped circle's corners
  within 0.02 cell of the tool's edge, against 0.37 cell rms on cell edges),
  and where two cuts' edges meet at an angle the corner lands on their
  intersection and stays sharp. Which edges are walls is still `edgeIsStep`
  (one predicate, #829); a stamped one-cell tab bridge keeps its walls, tops
  and real width. A wall edge with no crossing (the grid's own edge, data from
  before) stays on its cell edge. The tops, both wall strips and the underside
  read the same per-corner offset, so tops meet walls with no gap or overlap.
- The pass writes one RGBA8 `(cols+1) × (rows+1)` texture: the corner's X and
  Z offset and the wall's direction there (the sum of the crossing normals),
  which the wall strips light with. It runs over the whole grid on build and
  over the dirty rectangle plus its reach during playback, after the dirty
  crossings are uploaded. Wrapped (Around) and square-blank grids record no
  crossings and keep cell-edge walls; their periodic seam would need its own
  corner lookup.
- Inside a cell, a flat block's surface is exact once the cell spans two
  pixels or more (issue #1209). The flat kernel records, beside `topZ`, the
  move that set each cell's height (`grid.winners`, 4 bytes per cell, indexing
  `grid.moveTable`, `moveTable.ts`); a lowered cell takes the move, and a move
  that leaves a cell at the same height (a shared floor, the stock bottom)
  takes it only if the cell's centre lies more deeply inside its footprint,
  the lower table index on a tie, so the winner never depends on move order.
  Heights are unchanged by this. The surface shader then evaluates, at the
  fragment's exact sheet position, the cutter surfaces of the winners of the
  2×2 cells whose centres surround it plus each winner's neighbour on either
  side in cut order (the next segment of the same pass), with the kernel's
  own per-move formula (`WINNER_CUT_GLSL` in `winnerShader.ts`), and takes
  height, slope and cut-through from their minimum. A cell whose centre is cut
  through draws its top too, so a thin skin inside it shows; one with no
  material beside it is skipped up front. Below two pixels per cell the
  shipped stencil path runs unchanged. On the guitar this rebuilt the exact
  height within 1e-4 in at all but about 0.1 % of sub-cell points on the
  finished surface and 1 % on the through-cut rim (P1, #1209), against 83 %
  and 33 % for the cell sample.
- The move table is a texture of two RGBA32F texels per move (from, tool slot,
  to), at most `MOVE_TABLE_TEXTURE_MAX_ROWS` rows of
  `MOVE_TABLE_TEXTURE_WIDTH` (WebGL2's guaranteed size, about 2.1 M moves); a
  longer program falls back to cell-sampled shading and logs why. Winners are
  an R32UI texture uploaded with the heightfield's dirty region
  (`winnerShading.ts`). Playback appends its pieces to the prior operations'
  table, so base winners keep their meaning, records each piece's own index,
  and passes how far through the table the cut has got: entries past it are
  ignored and the current one is clamped to its elapsed fraction, so nothing
  shows ahead of the tool. Both the CPU kernel and `WINNER_CUT_GLSL` evaluate
  the exact closed-form 3D swept cutter lower envelope over the covered chord
  `[tLo, tHi] ⊆ [0, maxT]` on sloped flat milling moves (issue #1374), so
  subdivided ramp pieces reproduce the same swept surface as the unsplit move.
- Only a flat block records winners. Around, square blanks and flat round bars
  keep `winners` undefined and compile exactly the shader they had; a cell a
  non-rectangular stock profile leaves empty, or one lowered without a table
  index, is marked unknown and keeps the sampled surface around it.
- Static and playback views use the same rendering contract.

Implementation is centered in `src/engine/simulation/` and
`src/components/simulation/SimulationViewport.tsx`.

## Square blanks

A square blank is simulated exactly like the round bar: the same radial
heightfield (one radius per cell), the same cutting kernel (`applyMoveToGrid`),
the same playback controller and GPU renderer, and the same synchronous app
path. There is no separate square material model or simulation worker.

The only difference is the starting radius per cell. `createSimulationGrid`
fills `topZ` from `seedSquareTopZ` in `src/engine/simulation/grid.ts`
(`halfSide / max(|sin θ|, |cos θ|)`, constant along the bar) instead of a
uniform `stockTopZ`, and snapshots that as the immutable `initialTopZ`.
Removal statistics compare each cell with its own `initialTopZ`, so a virgin
square reports zero removed. `grid.stockTopZ` remains the radial envelope — the
corner radius `side/√2` about the true pivot at `side/2` — and is used only for
render bounds and camera framing. Cutting, playback, reset, dirty uploads,
shaders and framing are the round bar's.

Decision: Frank, 2026-10-17, #1016 amendment — the exact square model was
removed in favour of this shared path.

## Round bars on flat setups

A rotary project keeps Top and Bottom setups, and those simulate on the same
top-down heightfield as a block (issue #1049). Seeding every cell from the
stock's bounding box drew the round bar as a square block, so
`buildSimulationSetupInput` also hands the grid the bar's real profile for a
flat setup (`flatRoundBar: { axis, pivot, radius, centre, length }`), and
`seedFlatRoundBarTopZ` fills each across cell with `pivot + sqrt(radius² − d²)`
— `d` is the cell centre's distance across the bar from its centreline — with
the grid's empty value where `|d| ≥ radius`. The result is snapshotted as
`initialTopZ` exactly as a square blank's is, so a virgin bar reports zero
removed; `grid.stockTopZ` stays the full stock thickness.

A Bottom setup needs no special case: `projectInSetupFrame` has already turned
the setup-local stock, and a round bar is symmetric about its axis, so Top and
Bottom describe the same profile. The limit is inherent to the heightfield — it
shows the bar's upper half only, and nothing below the equator is represented
(a cutter from above cannot reach it).

The lower half is drawn as a fixed surface instead (#1049 follow-up):
`createFlatRoundBarLowerHalf` builds a static half-cylinder of the bar's own
radius and length from the same descriptor — colour and light rig shared with
the heightfield. A round bar has no flat stock underside, so the boundary group
draws no underside quad for it: the half-cylinder is the bottom. The boundary
walls land on that cylinder instead of floating at the equator plane — at the
silhouette where the grid's edge reaches the radius, a little below it where a
cell boundary falls short — and the two along ends stop at the equator, where
the half-cylinder's flat end caps already are. A grid whose spacing does not
divide the diameter can put the outermost material cell boundary beyond the
radius (a Ø41 mm bar at 96 cells overshoots by 0.667 mm); the wall shader pulls
that boundary back onto the silhouette and the surface shader discards the flat
top beyond it, so the two surfaces join on the bar's real circle at any grid
spacing. `buildSimulationStockScene` mounts the heightfield surface, the
boundary and the lower half as one group, and both the static and the playback
view use it, so neither can mount half a bar. The round-bar wall variant uses
the lower half's world-space normals and depth darkening, so the surfaces meet
under one continuous shade with no gap or z-fight. Empty cells outside the bar,
and cut-through cells with no material above the cylinder, collapse their walls
and discard; the lower half is cut by nothing: it is the surface the Top cutter
cannot reach. The machinable upper half remains the heightfield exactly as
before. Block and square blanks have no descriptor, so their boundary floor
stays the stock bottom, their walls keep the established normals and their
scenes are unchanged; cutting, playback, reset and uploads stay the shared ones.

## Shading that shows the shape

Simulated stock has its own light (issue #1600), apart from the 3D view's. It
rides with the camera but comes from the left and high up, so a small change of
slope changes the brightness, and a block's top and sides differ from every
usual view.

- A graphics-card pass compares each cell with the stock within about 1.2 % of
  the longer stock side (6 to 24 cells) and stores how hollow or raised it lies.
  Hollows and the foot of steps are drawn darker, rims slightly lighter. Opposite
  cells cancel out, so level or evenly sloping stock is unchanged.
- It runs when the heights change, over the changed cells plus the reach, never
  per frame.
- A step is lit as surface at half a cell tall and as a wall from three cells,
  with a gradual change between. A fixed limit showed shallow ledges as broken
  dashes.
- Wrapped bars have the light but not the other two.

## Sharp view

The **Sharp view** button (issue #1600, off by default) redraws the visible stock
in finer cells whenever the camera has rested for 120 ms.

- The ordinary stock stays mounted. It is hidden only while a sharp window that
  covers everything visible is shown, so there is always a complete picture of
  the current cut. A new simulation, a lost graphics context or playback drops
  the sharp window first.
- A window is an ordinary flat grid whose textures are made on the graphics card,
  with cells of about 3.5 screen pixels. The surface, wall and outline shaders are
  the same ones. At that size the surface shader draws the exact cutter surface
  inside a cell, which shows everything wider than a cell.
- Thin walls, engraved lines and walls made of many small steps need cells of
  about 1.5 pixels. They are tried once the first cells were cut and drawn within
  400 ms, and a stock keeps them when they took under 300 ms themselves. The time
  of the first cells alone says little: a card that was idle needs as long for
  those as for fine ones. Each slow time is taken again before it counts, as it
  can be shader preparation or a busy moment.
- Seen from above, one window covers the visible part. A tilted view uses up to
  three inside each other: the first holds everything visible, each next one the
  visible stock up to a shorter distance, in smaller cells. Their number and
  distances are those needing the fewest cells. All windows together get at most
  twice the cells that would fill the screen; beyond that, all cells grow alike.
  No window is coarser than the ordinary grid.
- Each window leaves the middle to the finer one inside it, but reaches two cells
  under it, a fixed small step further back. Their heights differ slightly at the
  join, and the overlap leaves no gap. Hollow and rim shading changes over to that
  of the window around it near the edge, so the brightness does not jump. That is
  settled when the shading is worked out, coarsest window first: each window
  changes over to values that are already final.
- Every move of the move table is drawn over its reach with the replay's cutter
  formula, and the depth test keeps the lowest. Cuts reaching a cell at the same
  depth are told apart by reach, as in the replay, because the winner also places
  the wall beside the cell.
- Cells past the stock's sides count as empty, and the wall between is put
  exactly on the side.
- It covers a flat block cut from one side by the cutters the move table can
  describe. Verify, Around, round bars, shaped stock, stock cut from both sides
  and Play tool keep the ordinary grid. Statistics always come from that grid.
- The stock must fill a rectangle. A drawn rectangular outline may leave out the
  grid's last column or row, whose cell centres lie just past its side.
- A cut or wall narrower than a cell still breaks up into dashes, as on the
  ordinary grid. With fine cells that is less than about 1.5 pixels.
- On every flat block, sharp or not, tops and walls reach a hair past their own
  edges (`CRACK_OVERLAP_GLSL`). Without that, rounding leaves cracks along the grid
  lines that show the underside as dark specks.

## Invariants

- A stock shape never selects a different grid, cutting kernel or playback. A
  square blank or a flat round bar changes only the per-cell starting heights
  (`seedSquareTopZ` / `seedFlatRoundBarTopZ`); a square blank also changes the
  radial bounding envelope (`grid.stockTopZ`), and a flat round bar adds one
  static render-only mesh for the lower half the heightfield cannot represent,
  removes the flat underside quad, clips the surface and walls to the bar's
  silhouette, and lands its walls on that lower half, with no effect on
  simulation state.
- GPU data is derived render state; it never becomes the simulation source of
  truth.
- Texture updates use the smallest valid dirty rectangle when practical.
- Empty/cut-away cells do not create false top surfaces or invalid normals.
- Stock top, bottom, units, grid transforms, and tool pose use one coordinate
  convention.
- Simulation runs one machining setup at a time, in that setup's local frame:
  `src/app/simulationSetup.ts` turns the project and the stock-space toolpaths
  into it once, so the grid always sees a top-down stock and a Bottom setup
  cuts from the top of the turned stock. `withStartingStock` replays earlier
  setups on that physical blank only. Each separate layer starts fresh.
- Two-sketch stock seeds the grid from the intersection of the XY outline,
  side profile and current layer. `originalTopZ` and `originalBottomZ` preserve
  the uncut column, while `topZ` and `bottomZ` bound remaining material.
  A through-cut sets the top to zero. Depth statistics stop at the local
  underside, so a gap above the table contributes no removed material.
- GPU resources are disposed when grids or viewports are replaced.
- Detail controls remain bounded by memory, upload, and rendering cost; higher
  nominal resolution is not automatically safe on every device.
- Playback correctness must not depend on frame rate.

## Fallback and compatibility

WebGL capability failures should produce a clear fallback or error rather than
silently showing an incorrect stock model. Rendering optimizations must preserve
the CPU simulation result and may be disabled independently of toolpath
generation.

## Verification

Simulation rendering changes should include focused grid/playback/GPU helper
tests, lifecycle and disposal review, `npm run build`, and manual playback at
low and high supported detail. Changes to rendered controls or browser boot
paths also require the relevant e2e smoke.
