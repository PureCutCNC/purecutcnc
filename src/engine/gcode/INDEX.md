# INDEX — src/engine/gcode/

Export: turns generated toolpaths into a program for the project's machine.
Despite the folder name, the program is not always G-code — a machine
definition names its **output dialect** (issue #953), and the ShopBot one
exports native part files (`.sbp`). Design reference:
[`planning/G-code_Export_Design.md`](../../../planning/G-code_Export_Design.md).

## How export is split

`runPostProcessor` picks the dialect — dropping a plasma cut on a machine that
is not a plasma table before the emitter sees it (#960), and an operation this
machine's rotary axis cannot run (#393) — and does nothing else.
What the machine is asked to do is decided once, for every dialect, in
`motionPipeline.ts`; a dialect's emitter only spells the result. New behaviour
goes in the pipeline. New syntax goes in an emitter. A dialect is never
special-cased inside another dialect's emitter.

That covers sequencing as well as motion. Whether the tool changes, when the
spindle starts, is restated at a new speed and stops, and when coolant comes
on are one decision (`planProgramSequence`), because two copies of it drift:
the first ShopBot emitter kept its own and dropped a spindle-speed change that
the G-code emitter restated. An emitter keeps only what it has written so far
(modal words, position, speeds).

| Dialect | Emitter | Motion parser (debug view, round-trip tests) |
| --- | --- | --- |
| `gcode` (default; every definition without the field) | `postprocessor.ts` | `gcodeMotionParser.ts` |
| `opensbp` | `opensbpEmitter.ts` | `sbpMotionParser.ts` |

## Files

- `index.ts` — public API.
- `machineTemplateDiagnostics.test.ts` — #1119: the structural reader is
  byte-identical to the strict one for valid definitions, every offending line
  is diagnosed, the still-invalid #1109 variant is kept and selected, and
  export produces no program with tool changes/coolant off or on.
- `types.ts` — `MachineDefinition` and its two zod readers (#1119): the strict
  `MachineDefinitionSchema` (structure plus `templateRuleViolations`, used for
  anything the app writes) and `MachineDefinitionStructureSchema` (capability
  checks and defaults only, used to load persisted project snapshots and the
  custom-machine library so a template-invalid machine is kept rather than
  dropped). `machineExportDiagnostics` is the pure export-eligibility list.
  Covers `motion.arcInterpolation`,
  `arcFormat`, the optional `motion.machineCoordinateCommand` — the block prefix
  for a machine-coordinate rapid, absent meaning G-code's `G53 <rapid>` and
  `null` meaning none — `motion.machineSafeZ`, the machine-coordinate retract
  height in **millimetres**, converted to the program's units at emission,
  default 0 = the top of travel after homing — the optional
  `motion.rapidSpeedXY` / `rapidSpeedZ` (mm/min, #642), `outputDialect`,
  `machineKind`, `plasma` and `rotary`
  blocks), `resolveOutputDialect`, `machineCoordinateRapidCommand`, the rotary
  helpers `rotaryWord` / `rotaryBorrowedWord` / `rotaryBorrowedAxis` /
  `rotaryDirection` (program letter, physical motor, project axis and rotary sign),
  `PostProcessorInput`/`Options`/`Result`, and `OperationMotionTrace`.
- `templateRules.ts` — the template classes and their allowlists (#1057 slice
  F): which field is a *program header*, *tool change*, *footer* or an *inert*
  in-program template, what each may contain, and the refusal message naming the
  field and the offending word. `machineTemplateDiagnostics` (#1119) is the
  same walk as structured data: template path, one-based program line (embedded
  newlines included, every offending line reported), offending text and word,
  and the broken rule. It is a pure function on a definition, used by the
  schema, the export guard and (slice C) the editor and load warning. `types.ts` runs it in the schema's
  `superRefine`, so machine import, the editor and project snapshots all refuse
  a definition that breaks a class. It expands the emitter's `{placeholder}`
  syntax before judging a line, so `{unitsCommand}` is judged by the command it
  becomes and a controller-owned feed expression (`F#<_hal[...]>`) is still a
  feed word. Slice H adds three boundaries: the comment marker pair is an exact
  per-dialect allowlist (`(`+`)`, `;`+empty in G-code, `'`+empty in ShopBot) and
  templates are scanned with the *dialect's* comment syntax, never the
  definition's own field; a numeric placeholder may only be the value of a
  fixed word letter it is safe under (`T`/`H` tool number, `S` RPM, `F` feed,
  `P` material number), never a G/M number and never joined to a following
  value — since #1119 it may end a word where the next word starts
  (`T{toolNumber}M6`) and may follow a completed word
  (`G43Z0.8000H{toolNumber}`); and a
  single-command field is judged whole, so a newline or semicolon cannot split
  it into separately-valid commands. `templateInjectionSweep.test.ts` runs every
  field against every injection pattern.
- `postprocessor.ts` — `runPostProcessor` (the dialect switch, linked pass selection and run-order comments, plus dropping a
  plasma cut before a non-plasma machine's emitter with `postPlasmaCutSkipped`,
  #960) and the G-code emitter: templates, modal tracking, canned drill cycles,
  line numbers. Its
  G-code plasma branch blocks a missing, non-finite, non-positive or
  round-to-zero effective drop/cut feed as an error before export (#983), and
  cuts it cannot read a safe height for (`postPlasmaSafeHeightMissing`). It
  tracks whether a touch-off has happened in the program: the safe rapid
  before the first one is in the operator's zero, and every Z after it — the
  retract, and a safe rapid before any later cut or operation — is measured
  from the sheet. A rotary angle (#393) is modal like X/Y/Z: the emitter writes
  it once per angle change under `rotaryWord`, never reduced to 0–360, never on
  a block that also carries Z (a turning rapid turns at the higher of its two Z
  values), and puts
  the program into inverse-time feed (`G93`) around a turning feed move, every
  such move carrying its own `F` on the motion block and the mode restored
  (`G94`) before any block that is not one: a rapid, an operation header or its
  dwell/positioning template, a tool change, a canned cycle, the spindle stop or
  the program end. It refuses a program whose own templates write the machine's
  rotary word, judged on the rendered lines the program actually writes
  (`postRotaryTemplateUsesBorrowedAxis`).
  A Top or Bottom program of a manual-index rotary bar starts with the bar's
  own turn (#1054 slice 2b): a rapid clear of the bar, then a rapid of the
  rotary word to 0 or 180 through `rotaryDirection`, before any operation's
  moves. The header says the program does it, and X/Y are left unknown
  afterwards so the first operation writes its own position. The clearance
  retract is always a machine-coordinate rapid (#1054 fix 2): the emitter no
  longer infers tool-length compensation from template text (`G43`/`G44`/
  `G49`, including compact spellings the old scan missed), because only the
  machine frame is independent of the work offset and compensation. The height
  is the machine definition's own Safe Z (`motion.machineSafeZ`, stored in
  millimetres and converted to the program's units at emission, default 0 =
  the top of travel after homing, #1054 fix 3/fix 4). It is never derived from
  the project origin, units or Safe Z: `G53` is the machine's zero, which the
  app does not know. A machine with no machine-coordinate move is refused with
  `postRotaryTurnWithoutClearance` rather than turned.
  A program ends at a known orientation (#1103 slice ca-h, which replaces
  #1091's "stay where you ended" with a **forward-only** turn; #1091's no
  closing *unwind* still holds). After an operation that commands A — around,
  along, wrapped, and a Top/Bottom manual-index bar program alike — its own
  final retract is followed by a machine-coordinate retract (#1054) and a rapid
  of the rotary word to the next whole turn, `360 * ceil(lastA / 360)`: 0 up,
  never a rewind and never a modulo-360 wrap. An operation already on a whole
  turn writes no move, only the instruction. The block after it is the program
  comment `A is at <value>, 0 up. Zero A before the next operation.` (a comma,
  not the handoff's parentheses: a parenthesised dialect cannot nest a pair).
  A manual-index program commands its A once, at its opening turn, so its end
  turn is written after its last operation only — turning after each operation
  would cut a later one on the wrong face. The last operation's retract is
  still its own; the turn follows it.
  A rotary block may carry a **Zero A** line (`rotary.zeroA`, #1103 slice
  ca-h), e.g. `G10 L20 P1 A0`. It is unset on every bundled definition and by
  default (the optional field is the whole format change: a definition saved
  before it reads as unset, with no version bump and no migration). When it is
  set, every rotary operation opens with it after a clearance retract and
  before its first turn, so the operation starts reading A0 wherever the bar
  is, and no pause is needed. When it is unset, a program with a further
  rotary operation writes the machine's pause template and
  `Zero A at 0 up, then resume.` between two rotary operations, never after the
  last — and if that template is empty or only a comment (both are accepted),
  the program writes `M0` anyway rather than leave the instruction without a
  stop. Either way the operator has just made the current orientation A0, so
  the emitter restarts its tracked A at 0 after the stop: the next operation's
  own positioning word is written again instead of being suppressed by the
  pre-pause number. The line is validated as a template (`zero-a` in
  `templateRules.ts`): only the forms that set the rotary axis's coordinate to
  zero and move nothing are accepted — `G10 L20 P<n> A0` or `G92 A0` — so a
  moving line is refused, and two definition-level checks apply. The axis must
  be **this** machine's: A on its own fourth axis, the borrowed letter on a
  borrowed motor (zeroing a real X/Y work coordinate is refused). A positive
  `P` must also name the system the machine selects (`G10 L20 P<n>` writes
  offset n unconditionally, it does not follow the selection: on a `G55`
  machine `P1` changes G54 and leaves the active A alone), so `P0` — the active
  system — and `G92` are accepted whatever the selection, an empty selection
  means the G54 default, and an unknown selection accepts only those two forms.
  The export dialog shows one note when a program turns the bar and the
  machine has no Zero A line. On a square blank a template Z move before an A word also
  rapids to the generators' travel height whenever the tracked Z is unknown,
  because the last operation may have descended at a constant angle.
  **Machine templates are restricted by class** (#1057 slice F, Frank's
  decision 2026-10-21). `templateRules.ts` classifies *every string field* of
  the definition schema — `MACHINE_STRING_FIELDS` is the table validation walks,
  and a test enumerates the schema's string paths so a new field without a class
  fails before it can reach an emitter. The schema refuses a definition that
  breaks its class: a *program header* may only set up modals (`G90`, `G17`,
  `G40`, `G49`, `G80`, `G94`, `G92.1`, `G97`, `G91.1`, a bare `G0`/`G00` with
  no axis word, units, work-coordinate select, a bare program number, a fully
  scanned parameter assignment, comments, non-moving M codes) with no other
  motion or axis word; the *tool change*, the
  *footer* and the program-end command may do anything; and every template that
  runs inside the program (spindle, coolant, pause, operation header,
  inverse-time, units, canned cycle, plasma torch, material/THC) is inert — no
  motion word, axis word, mode change, O-word or macro expression. The inert
  allowlist is `G4` and the spindle/coolant/pause/end M codes only: `G40`,
  `G49`, `G61`, `G64`, `G80` and `G97` change controller state and are legal
  only in the header, the tool change and the footer. A *single-word command*
  field (rapid/linear/arc words, feed/RPM prefixes, units, the peck word, the
  machine-coordinate retract, the plasma probe/set-zero) is matched whole
  against its own pattern, so `rpmCommand: "G91\nS"` is refused; a *numeric
  placeholder* may end a word where the next word's letter begins
  (`T{toolNumber}M6`) and may follow a completed word
  (`G43Z0.8000H{toolNumber}`), but it may not become a G/M number
  (`M{toolNumber}`) or absorb a following value (`T{toolNumber}5`, #1119); every
  other placeholder that carries operator text (`{programName}`,
  `{operationName}`, `{operationDescription}`, `{toolName}`) may appear only
  inside a comment, and
  the emitter strips the dialect's closing marker, `;` and newlines from that
  text. The purpose templates keep exactly their own word (`G93`/`G94`,
  `G20`/`G21`, the torch's `M3`/`M4`/`M5` with an optional `S` and `$` selector,
  the material/THC output commands and parameters). Machine import, the editor
  and project-snapshot loading all go through that schema, so a definition that
  could move from a template is refused before an emitter sees it. The emitter
  therefore no longer carries the per-axis invalidation and re-entry that
  slices B–E added for arbitrary templates; what remains is the restart block
  below.
  **After every emitted tool change** — including the first operation's tool
  load, because a tool-change template may still do anything — the program
  restarts in one block: `G90 G94 G17` (distance, feed and plane modes), the
  units word, one stated rapid to a proven safe Z (a bar Top/Bottom program
  always uses the machine-coordinate Safe Z — on a square blank too, because a
  work height is not proof after a tool change; a square blank that turns in
  any other program uses its travel height; otherwise the operation's own rapid
  clearance, `plannedSafeZ` never a cutting point), then one rapid with X, Y
  and the rotary word, all stated to the exact point that move starts from. A
  bar Top/Bottom program states the setup's own A angle on that block after
  every tool change, not just when the toolpath happens to carry one. A feed or
  an arc that starts the operation gets one more rapid to its own start plane.
  A program written with tool changes off has no tool change and no block, and
  is byte-identical to the base (`templateByteIdentity.test.ts`); it still
  places the start after the opening manual-index turn, before any feed. A
  tool change may have moved the bar without the program restating the angle,
  but the program no longer owes a closing unwind for it (#1091); the last
  stated angle is simply the last angle the toolpath wrote.
  ShopBot's part file writes the equivalent after `C9`: `SA`, a `JZ` to the
  safe Z, then a `J2` to the start.
  Canned drill cycles are written only on a machine that borrows no motor and
  for a toolpath with no angle anywhere (#393); otherwise the expanded moves
  are used, as on a machine with canned cycles off.
- `programToolNumbers.ts` — rejects ambiguous or invalid T-numbers within the tools used by one program before dialect emission. `programToolNumbers.test.ts` covers filtered programs, sparse G-code and ShopBot numbers, and the project save guard.
- `motionPipeline.ts` — the dialect-neutral half of export:
  `planProgramSequence` (tool changes, spindle start/restate/stop, coolant,
  feed and speed fallbacks, and unexecutable tool-change
  warnings; its plasma branch decides skipped operations, the selectable
  QtPlasmaC material range and the material handshake for controller piercing,
  #959, and serves either pierce mode), `planPlasmaPath`
  (torch-off travel and torch-on cuts, #959), `plasmaSafeZ`, `plasmaSheetZ` and
  `planPlasmaGcodeCut` (the G-code pierce safe height in the operator's zero
  and measured from the sheet surface, the stock top mapped like any toolpath
  point, per-cut heights and touch-off, converted to output units at emission,
  #983),
  `foldFullCircleArcs` (a complete
  counter-clockwise circle as one block, so QtPlasmaC's hole handling can
  recognise it), `crossAxisHeldByTouchOff` (issue #1156: the machine field a
  program holds by touch-off, or null — see "The cross axis" below),
  `lineCarriesAxisWord` / `lineHomesMachine` (the template scan: a letter with a
  value, one *physical* line at a time, so `; note\nG53 G0 Y0` and the compact
  `G90G28`/`G028` are read as words), `planOperationMotion`
  (project → machine transform, arc fitting, the emitted-arc fallback and its
  warnings, the motion trace), `planDrillCycles` (drill cycles in machine
  coordinates, for a dialect with canned cycles), `plannedSafeZ` (the highest
  Z the operation's own *rapid* steps reach — the clearance the generators set
  for them, or null when the path has none, so a cutting point can never become
  the restart block's height, #1057 slice F), `plannedStepStart` (the point a
  planned step starts from — an arc's own start, the previous step's end, or the
  first toolpath move's `from` — which the restart block states), `splitRapid`
  (the safe-Z split of a rapid, carrying a rotary angle so a rotation-only
  rapid is never dropped — the angle rides the XY block when there is one and
  otherwise a block of its own, never a Z block, in either direction of Z; a
  borrowed motor's letter is the angle, not a coordinate, so it never invents
  an XY block), `suppressAxisInSteps` (drop one machine coordinate from a
  planned sequence — a borrowed motor's linear letter; a held cross axis is
  removed at emission instead, so no other axis's words change), `planStepFeeds` / `inverseTimeFeedValue` and
  `planRotaryRefusals`
  (issue #393: each move's feed word — inverse-time `feed / length` for a
  turning move, where `length` is the true length of the path the tip draws in
  the stock's own frame, in closed form over the move's linear angle change, so
  a move whose tip speed touches zero inside it is exact rather than off by a
  corner — and the reasons an
  operation cannot run on this machine's rotary axis: no axis, no inverse-time
  feed, travel on the borrowed motor's axis beyond the one value the program
  may use across all its operations, a non-bar stock, canned-cycle drill holes
  with no expanded moves, a feed move or arc that carries an angle on one end
  only, a feed move that starts before the program has turned
  the bar to its angle, and the bar lying along the other horizontal axis than
  the machine's rotary (`postRotaryAxisMismatch`, #395); a **square** blank
  (#1016 C2-S4) is judged by the generation guard again before the angle gate:
  only a legitimate rotary rough/finish against a real model on a matching
  Around setup with a supported physical workholding / ordinary-clamp setup may
  post, every angle-bearing square path must be that operation whatever face it
  claims (a synthetic `A` path from a Top/Bottom or wrapped 2D kind is refused),
  the emitted cutter must be the project's own referenced row — the row's `id`
  is what `planProgramSequence` selects the program's tool number from, and its
  normalized `units` label must be the project's, so an entry naming another
  valid row or carrying a foreign unit label is refused even when its shape and
  numbers were spoofed to match; a removed, unusable, differently shaped or
  differently sized cutter fails closed too, rather than letting the check prove
  one tool clear and the emitter write another), a **turning** square **rapid** whose
  cutter's lowest point is below the corner envelope `barPivotZ + barMaxRadius`
  is refused in every mode (`postRotarySquareTurnBelowEnvelope`, #1016 C2 M1), and
  a below-envelope **cut** turn is admitted only for an around-mode square
  operation whose posted motion equals the operation regenerated for the current
  project move for move (same kinds, points exactly equal bit for bit, same
  order); anything else is `postSquareAroundToolpathStale` (#1045 slices K and
  M -- slice M removed the rough-before licensing: a finish only follows the
  model, with no clearing layers and no link to a rough, so a finish exported
  without its rough is legitimate; a missing preceding rough is an advisory
  warning, never a refusal). An along-mode
  cut turn below the envelope keeps `postRotarySquareTurnBelowEnvelope`, and
  the inverse-time refusal keeps its own whole-operation turning-feed test,
  independent of the angle tracker, so an unestablished constant-angle feed
  cannot hide a later turning feed and change which refusal a round bar reports
  (#1016 C2 M1 P2), a non-rotary kind or a
  stale wholly-angle-free rotary toolpath is refused, and `rotaryCentreline` returns
  the true pivot (`barPivotZ = side / 2`) whichever bar shape the stock is;
  `planStepFeeds` throws
  when an emitted step no longer pairs with the project move its feed comes
  from), and the emitted-number
  helpers arc validation judges
  with. It is the only caller of `projectToMachinePoint` during export, and
  the only place an operation's machining setup is applied (issue #944): the
  setup's frame is resolved once per operation and passed to the transform,
  for moves and drill cycles alike. `planDrillCycles` takes the operation for
  that reason. `planProgramSetup` (issue #946) decides what a program says
  about its setup, for every dialect: the header comment lines, the angle a
  manual-index program turns to before its first operation (or null when the
  machine cannot turn it), an error when a program holds operations of more
  than one setup or one its setup refused to cut, and a warning for a second
  setup with no registration. It returns no header for a project with a single
  setup, except an Around one (#395) and a Top/Bottom one of a rotary bar
  (#1054 slices 2 and 2b), which are always annotated.
- `setupPrograms.ts` — one program per setup (issue #946):
  `planSetupPrograms` splits an export's operations by setup and names each
  file (`<project>_01_top`; a single-setup project keeps exactly today's
  name), and `setupHeaderLines` / `describeTouchOff` / `describeRegistration`
  build the plain-text header each dialect writes as comments. An Around setup
  (#395) is its own program even when it is the project's only one, and its
  header says `AROUND THE BAR, BAR ALONG <axis>` with the rotary-zeroing line
  in place of registration and, on a borrowed-motor machine, the line telling
  the operator to set the tool over the centreline by hand;
  `setupLacksRegistration` is false for it (a chuck locates the bar).
  A Top or Bottom setup of a rotary project on a bar (#1054 slices 2 and 2b)
  carries a header even when it is the only setup, and adds the manual
  indexing. On a machine with no rotary axis it is the operator's own move —
  `ROTARY: SET A TO 0° BEFORE RUNNING` on Top,
  `ROTARY: SET A TO 180° - TURN THE BAR ABOUT ITS AXIS - BEFORE RUNNING` on
  Bottom, and `ROTARY: RETRACT THE SPINDLE CLEAR OF THE BAR BEFORE TURNING A`
  — and no A word is emitted. On a machine with a rotary axis the program
  turns the bar itself, so one line says so instead:
  `ROTARY: THE PROGRAM TURNS <word> TO 0°/180° AFTER RETRACTING - CHECK THE
  BAR IS CLAMPED`, where `<word>` is `rotaryWord` (A, or the borrowed motor's
  letter), and the emitter writes the retract and the turn under it. The
  single-setup file name is unchanged, and `planProgramSetup` warns (naming
  the setup) when a Bottom setup flips about the other axis than the bar lies
  along instead of rewriting it. Since #1156 slice ny-b, a program that holds
  its cross axis by touch-off passes that decision in as `heldCrossAxis`: the
  header gains one line after `TOUCH OFF:` (`Y IS NOT WRITTEN: ZERO Y ON THE
  BAR'S CENTRELINE AND LEAVE IT THERE`, with the program's own cross letter),
  and the measured fallback sentence names the along-bar distance instead of
  an `X… Y…` pair, so the engine's `;` comments carry no `Y<digit>`/`Y
  <digit>` word either.
- `opensbpEmitter.ts` — ShopBot part-file emitter. Its header comment cites
  where the syntax comes from and what was deliberately not consulted; keep it
  accurate when the emitter changes.
- `arcFitting.ts` — export-stage arc fitting: Kasa circle fit, direction
  detection, ≤ 90° splitting, and `resolveEmittedArc` / `applyEmittedArcFallback`,
  which judge an arc by the numbers actually written. A move that turns the
  stock is never part of a run (#393): an arc is one planar circular motion, and
  a rotary axis moving through it is not.
- `edgeArcExport.test.ts` — #1253 inside edge route on the reported opening.
- `tabDescentFeed.test.ts` — the F posted on GRBL coming down off a tab (issue #1619): edge routes with every
  entry, waterline and 3D cleanup, rectangular and smooth, and that only feeds change.
- `sharedArcExport.test.ts` — metric and imperial edge routes, pocket rings, generated round joins, and a straight polygon with the same input vertices as a sampled circle.
  GRBL and ShopBot preserve the straight roughing moves at all five depths
  and still post the finish fillets as arcs.
- `gcodeMotionParser.ts` — read-only parser for the emitted G-code (issue
  #356); reconstructs planar motion analytically. Given the definition's rotary
  word and inverse-time commands (issue #393) it reads the angle modally — the
  borrowed motor's letter is the angle, never a linear coordinate — and keeps a
  `G93` F word as inverse time (`inverseTimeFeed`, 1/min) rather than a speed.
  The feed **mode** is modal but that F is not: a feed move (`G1`/`G2`/`G3`) in
  inverse-time mode without a positive F on its own block is what a controller
  rejects, so it takes the parser's existing downgrade path and reports
  `unsupported` rather than verified with a borrowed F; an F on a line of its
  own does not count. A `G53` block is a machine-coordinate move, not a work
  position (#1054 fix 4): it is not added to the work-frame trace and it leaves
  the tracked work Z unknown until a later block states one. Since #1261 a
  Z-only `G53` rapid is understood as a retract (the grblHAL footer, the bar
  clearance retract) and a rapid after it that states no Z is kept at the last
  work Z and marked `workZUnknown`; both are `info` notes. A G53 that moves X/Y,
  a bare G53, or a *feed* after the retract without a Z still downgrade to
  `unsupported`. Also since #1261: every feed move carries the modal `F` it ran
  at (`feed`); `G20`/`G21` are tracked; given the definition's `cannedCycles`
  block the parser expands G81/G82/G83/G73 into the plunges, pecks and
  retracts LinuxCNC documents (G98/G99, `R`, the definition's peck word, `P`,
  modal repeats at a new X/Y, the cancel command; the 0.010 in peck clearance),
  G73's in-hole retract flagged `chipBreakRetractApproximate` — without the
  block a cycle stays `unsupported`; a probe (`G38.2`–`G38.5`) and the
  `G10 L20`/`G92` Z touch-off after it are not moves (every move after it
  carries `touchOffZ`, Z measured from the probed surface); `G92 A0`-style
  rotary zeroing restarts the angle without a turn; `G28`/`G30` and any other
  work-offset change are `unsupported`. Findings come back twice: English
  `warnings` for the debug view and structured `notes` (code, line, severity,
  command) for product code; `statedAxes` says which machine axes any block
  states. A program with no rotary word and no `G93` parses exactly as before.
- `sbpMotionParser.ts` — the same for emitted SBP. Understands exactly what
  `opensbpEmitter.ts` writes and reports anything else as `unsupported`. Since
  #1261 it reads `MS` speeds back as each move's `feed` (units/min: the XY
  speed for a move that travels in XY, the Z speed otherwise) and returns the
  same `notes` and `statedAxes`.
- `exportedMotion.ts` — `exportOperationMotion` (#1261, slice 1 of #1267):
  posts one operation alone (no tool change, no coolant), parses it with
  `parseExportedMotion`, flattens arcs in machine space within half the export
  tolerance and maps every point back to project space with
  `machineToProjectPoint`, the operation's setup frame and the rotary angle.
  Returns the program, `ExportedToolpathMove[]` (plain `ToolpathMove`s the
  simulation can replay, plus `feed` / `inverseTimeFeed`), a status and
  `reasons` — structured codes with a severity and a count, never English.
  A machine axis the program never states (a borrowed rotary motor, a cross
  axis held by touch-off) is filled from the toolpath (`axisNotStated`); the
  opening turn of a manual-index bar program is taken out of the angles,
  because the setup frame already is that turn (`manualIndexTurnRemoved`); a
  touch-off's Z is mapped back from the stock top. A program with no feed move
  for an operation that has some, where the post gave a warning, is the post
  refusing the operation (`operationRefused`, `failed`).
- `exportParity.ts` — `compareExportedToInternal` and the one-call
  `verifyExportedOperation` (#1261). Compares feed moves both ways (sampled
  point-to-segment distance through a spatial grid: every exported cut near an
  internal one, else `extraCut`; every internal cut near an exported one, else
  `missingCut`), in the stock frame — a turning move is unturned about the bar
  (`stockSpacePoint`) — so segmentation and arc fitting are not deviations; an
  internal move's `arcChordError` widens the tolerance for that move only. The
  feed check takes the plunge feed for a plunge and the operation feed times
  `feedScale` otherwise, an inverse-time F as feed over the stock-frame length
  (with the rounding of a short move's ends), and accepts a vertical move capped
  at the plunge feed (ShopBot's Z speed). Plasma leaves plunges out: the torch's
  Z is a height, and the pierce is the controller's sequence. Verdict
  `verified` | `deviation` (kind, stock-frame location, distance, operation) |
  `unverified` (`exportUnsupported`, `exportFailed`, `noCutMoves`). The public
  types are the contract slices 2 and 3 consume: add, never rename.
  `exportParityTolerance` is twice the export tolerance.
- `exportParity.matrix.test.ts` — the coverage matrix: every operation kind
  (drilling per drill type, plus wrapped Around pocket/engrave) generated by
  the real generator, posted on every bundled post that can run it, Top and
  Bottom, mm and inch, each cell's verdict asserted against an explicit table.
  `MATRIX_PRINT=1` prints the observed table; `MATRIX_DUMP=<cell key>` prints
  one cell's program, reasons and deviations. Known non-verified cells and why
  are commented in the table.
- `exportedMotion.test.ts`, `exportParity.test.ts` — the read-back (setup
  frames, units, feeds, canned cycles, G53 footer, rotary, manual index,
  refusals) and the comparison (resegmentation, moved/missing/extra cuts,
  feeds, the stock frame, the grid against a scan).
- `motionDebug.ts` — helpers from the retired exported-motion debug view
  (issue #356; the view was replaced by the simulation's Verify mode, #1269):
  `parseExportedMotion` (parses in the definition's own dialect, handing the
  G-code parser the definition's rotary word and inverse-time commands, and
  since #1261 its canned cycles; used by `exportedMotion.ts`),
  the exported-vs-source diagnostic — which compares the rotary
  angle at each endpoint as well as X/Y/Z, and does not compare a borrowed
  axis's coordinate the program cannot carry — and the three-layer model
  builder.
- `rapidSpeed.ts` — rapid speeds for time estimates (#642): the low defaults for
  a machine that states none, `resolveRapidSpeeds` (project units per minute),
  `statesRapidSpeeds`, and `rapidMoveSeconds` (slowest axis, no acceleration).
  No emitter reads the speeds.
- `utils.ts` — number formatting, `projectToMachinePoint` and its inverse
  `machineToProjectPoint`. Both take an optional setup frame
  (`src/engine/setupOrientation.ts`): the point is turned into the setup-local
  frame before the origin offset, and Top passes none. The rotary angle
  (issue #393) goes out multiplied by `rotaryDirection` and comes back divided
  by it; a point with no `a` gains no key in either direction.
- `definitions/` — bundled machine definitions (`BUNDLED_DEFINITIONS`) and
  `getActiveMachineDefinition`, the export boundary. `shopbot.json` is the one
  non-G-code definition; see the note below. `qtplasmac.json` is the experimental
  QtPlasmaC table, controller-owned piercing, whose torch path is written (#959);
  `grbl-plasma.json` is the G-code-owned counterpart (per-cut touch-off, #983),
  whose probe/pierce/dwell/cut sequence is written on the same pipeline.
  `BUNDLED_ROTARY_DEFINITIONS` (#1153, #1297) derives the rotary machines from
  the grbl/grblhal/mach3/uccnc/linuxcnc JSON — direct borrowed-motor GRBL,
  borrowed-Y GRBL with gSender, a Grbl fork with its own A (`angleScalesWithUnits`), and own-A grblHAL/Mach3/UCCNC/LinuxCNC —
  with no `about` (they follow the bar through `pinRotaryAxis`) and no Zero A.
- `bundledRotaryMachines.test.ts` — the #1153 machines: each equals its base but
  for name and rotary block, the bar-axis resolver and copies that pin it, the
  millimetre rule (`rotaryEnforcesMm`, `postRotaryInchUnits`, the emitter
  backstop through `emitProgramWithoutPlanning`), the editor flag and the notices.
- `legacyMachineParity.test.ts` + `legacyMachineParity.json` — 42 frozen pre-#956 output cases across every existing machine, both units, arcs, tool changes and drilling; only the clock date is normalized.
- `plasmaOutput.test.ts` — the QtPlasmaC torch path (#959): material handshake order and when it repeats, the selectable material range (0 and 1000000+ block), one torch pair per contour, no Z or numeric F, the small hole folded to one closed G3 with both a straight and the default arc lead-in (and the fold kept off a radius-format machine, where a closed R arc is a controller error), skipped milling operations, the blocking missing-material error, and physical direction under a mirrored axis.
- `plasmaGcodeOutput.test.ts` — the Grbl plasma torch path (#983): safe Z in the
  operator zero, probe → set zero → pierce-height rapid → M3 → dwell → drop at
  the plunge feed → cut at the cut feed → M5 → safe Z for every contour, the
  switch offset applied negatively (absent = 0), mm→inch conversion of the
  touch-off fields at emission, configured heights emitted even when pierce is
  below cut, line and arc leads, mirrored-axis direction, skipped milling
  operations, and no M4. Also the two Z frames around the touch-off, with the
  project Z zero on, below and above the sheet top in both units: only the
  first safe rapid is in the operator's zero, every retract and later safe
  rapid is measured from the sheet, and nothing travels at or below cut
  height. Cuts with no safe height block the export, and a plasma cut on a
  machine that is not a plasma table is left out before the emitter with
  `postPlasmaCutSkipped` (#960).
- `plasmaGcodeFeedRegression.test.ts` — the #983 drop feed through the real
  store → generation → export path, with no fixture feed override: the example
  torch drops at its own 300 mm/min, so a first export from a new project
  (Add operation importing from the bundled library, which gives the entry
  written in the project's units, as it stands) is not blocked and every
  drop spells it, `F300.000` or `F11.8110`; a torch with no drop feed — cleared
  by the operator, stored without the field or with 0, or imported from a
  library entry that lacks it — still blocks; configuring the tool before or
  after operation creation succeeds, mm/inch conversion including a tool in
  another unit, and every invalid effective feed (missing, NaN, Infinity,
  negative, positive-but-rounds-to-zero) blocks with
  `postPlasmaPlungeFeedMissing` / `postPlasmaCutFeedMissing` while QtPlasmaC
  writes the same program whatever the drop feed.
- `*.test.ts` — `postprocessor.test.ts` (G-code), `templateZRetract.test.ts`
  (the restart block after a tool change, #1057 slice F: the exact block per
  bundled dialect — GRBL, LinuxCNC, Mach N-numbers, generic and ShopBot — a
  tool-change template ending at `G0 Z-2` and one switching to `G91`, two-tool
  programs, a feed-first start plane, a rotary angle and the tool-changes-off
  control, plus the mutations that must fail), `templateRestrictions.test.ts`
  (every restricted template field refuses a motion/axis/mode/macro word with a
  message naming field and word; the header's own class; tool change and footer
  accept anything; every bundled definition validates; machine import reports
  the refusal; the #1119 relaxations with each still-refused counterpart),
  `issue1109MachineMigration.test.ts` (the untouched #1109 snapshot
  `issue-1109-tab-ramp-original.camj` loads with `avid-mach4-inch-shop`
  selected and posts its saved `G00`/`G91.1` header and joined
  `T{toolNumber}M6` / `G43Z0.8000H{toolNumber}` tool change),
  `templateByteIdentity.test.ts` (a tool-change-free program per
  bundled definition is byte-identical to `origin/integration/0.6.0`),
  `templateReviewFixes.test.ts` (the seven Codex review findings: every schema
  string field is classified, command fields refuse injected words, an
  assignment does not hide a trailing word, operator text is comment-only and
  sanitized, only the header/tool-change/footer may change state, the opening
  turn is followed by the start placement, a bar restart restates the setup
  angle, and a square bar restart uses G53),
  `motionPipeline.test.ts`
  (sequencing, drill-cycle transform, rapid split, and both emitters checked
  against one sequence), `crossAxisHeldByTouchOff.test.ts` (issue #1156: the
  programs `src/test/crossAxisPrograms.ts` builds are posted against
  `crossAxisHeldPrograms.golden.json`, frozen from the base commit — a
  rule-holding program's text is that golden with every cross word removed and
  the ny-b operator line added, byte for byte, the gSender axis-word test finds
  none, and `parseGcodeMotion` reads the same X/Y/Z/A after every block. From
  #1173 the five around programs are the exception: that slice changed their
  toolpath by design, so they are compared with a live rule-withheld render of
  the same toolpath instead (the origin one unit off the bar's centreline makes
  the emitter write the word on every block, and the held text must be that
  render with only the words removed), while their frozen entries stay as the
  pre-rule record. A bar along Y drops X and keeps Y; and each control — a
  tool-change template naming Y, an origin off the centreline, a manual-index
  Top setup — is byte-identical, still writes the word and gets no operator
  line. Slice ny-b's own cases: the measured touch-off fallback on a bar along
  X and along Y is reworded with no `Y<digit>`/`X<digit>` word while a block
  program at the same off-named origin keeps `X… Y… FROM THE FRONT-LEFT
  CORNER`; a borrowed-Y machine and every bundled (non-rotary) machine carry no
  operator line. A multi-line tool-change entry and a compact/leading-zero home
  (`G90G28`, `G028`, `G90G30`) each withhold the rule; a sub-format cross move
  keeps its block, and the X repetition on it, in a differential control whose
  origin is shifted off the centreline; and a 5 mm machine-plane arc program
  shows the format half withholding the rule while a sub-format one (radius
  0.0004 mm, every cross word `0.000`) still fits four arcs, so the arc clause
  alone withholds it — delete the clause and that control flips to holding),
  `opensbpEmitter.test.ts` (SBP and the dialect switch), `sbpMotionParser.test.ts`, `arcFitting.test.ts`,
  `gcodeMotionParser.test.ts`, `motionDebug.test.ts`,
  `trochoidalArcExport.test.ts`, `rotaryDefinition.test.ts` (the optional
  `rotary` block: bundled definitions gain no key, the block round-trips and
  its refusals, the `rotaryWord` / `rotaryBorrowedAxis` / `rotaryDirection`
  helpers, and the block surviving project save/load and the machine library),
  `setupExport.test.ts` (a Bottom operation
  exports turned for both dialects, the shared origin on and off the flip
  centreline, arc direction reversal, drill cycles, and Top with setups
  byte-identical to a project without them), `setupPrograms.test.ts` (how an
  export is split and named, the touch-off and registration wording, the
  header in G-code, parenthesised and SBP comments, a single-setup program
  byte-identical with no header, and the mixed-setup and refused-operation
  errors), `aroundExport.test.ts` (exporting an Around setup, #395: the Around
  header for both bar axes and both rotary drives, every real generated
  operation — pocket, Engrave, edge route and drilling — exported with no
  refusal, the across coordinate held by touch-off (since #1156 no own-drive
  program writes it) or the borrowed letter devoted to the angle, the establishing rapid, `G93`/`G94` with a
  hand-checked inverse-time word, no arc and no canned cycle, the multi-turn
  angle with no closing unwind, `postRotaryAxisMismatch`, and the program read
  back through `parseGcodeMotion` onto the flat toolpath; since #1103 slice
  ca-h the read-back reports the per-operation end turns as machine-coordinate
  blocks, and the engrave control pins the posted text with that turn; since
  #1156 slice ny-b an own-drive header is pinned with its held-axis line and
  the measured touch-off on the centreline).
- `rotaryOperationHandoff.test.ts` — #1103 slice ca-h parts 2 and 3, plus the
  correction round: the forward end turn to 0 up (after a machine-coordinate
  retract, never a rewind, no move when already on a turn, the instruction
  always written and in the dialect's comment syntax), a filled Zero A line
  once per rotary operation and ordered after the clearance retract and before
  the first turn, the pause only between rotary operations and its mandatory
  `M0` fallback for an empty or comment-only template, the tracked A reset
  after the pause (the next operation starting on a whole turn writes its own
  positioning word), and the `zeroA` field's schema round trip and template
  refusals — including a positive `P` that writes the wrong coordinate system
  (G55 with `P1`) and the active-system forms that stay valid.
- `squareRotaryOutput.test.ts` — the square blank through generation and the
  real posted program (#1016 C2-S4): both axes, both units, rough/finish and
  own / borrowed / reversed machines post nonempty angle-bearing inverse-time
  motion from the true pivot with no refusal; the round bar is byte-identical
  across the same 24-cell matrix to a fingerprint captured from the base commit,
  with the generated-date comment pinned exactly as `legacyMachineParity.test.ts`
  pins it, and both that baseline and the by-cutter square baseline pin fixed
  3-inch equipment so a change to the app's new-chuck default (#1112 R2 item
  23 moved it to the 4-inch starter) cannot move the control; axis mismatch, a machine with no rotary, borrowed-axis travel, a
  split-angle feed, a non-rotary square Around path and stale wholly-angle-free
  motion all refuse; the Z12 `A0 -> A45` probe is refused at export by
  `postRotarySquareTurnBelowEnvelope` with no angle posted, a turn just above
  the corner envelope is accepted and posts under `G93`, and the same low turn
  on the round bar of the same box still posts; a manual too-small chuck is
  preserved but refuses generation (no
  motion, `workholdingDiameter` naming the clamp and both diameters in project
  units) and output (no motion posted), hidden workholding still counts,
  axial-disjoint and end-face-touching supports are clear, off-centre and
  wrong-height rows refuse with `workholdingPlacement`, an invalid clamp row
  keeps the generic `postSetupOperationRefused` fallback, an ordinary
  clamp in the swept envelope refuses with `ordinaryClampOverlap` while a
  provably disjoint one passes, and
  a clamp past the blank end but inside the finite cutter-body overhang refuses
  — with an independent analytic cutter-body-vs-clamp witness — while one past
  that overhang is provably clear and passes; a clamp row with a non-positive
  height, a non-finite clearance and a degenerate blank all fail closed, as do a
  missing / empty-ref emitted cutter, a stale larger cutter, a same-radius
  cutter of the other supported shape, an unsupported `v_bit` on either side, an
  emitted row naming another valid tool row (a real tool-change program is
  refused), a normalized row labelled in another unit system, and a body whose
  radius is not half its diameter (with the flat/ball surface difference
  witnessed analytically), while a genuinely converted same-id row still posts;
  Frank's measured UI-test project
  (`squareRotaryChuckSwitch.fixture.camj`, kept out of `test-fixtures/` because the parity corpus requires every fixture there to generate: inch, 2 in square, the
  50 mm round-bar chuck loaded from format 3.3 **without** the shape switch)
  refuses both rotary operations with zero moves and `workholdingDiameter`,
  naming the clamp and both diameters in inches; moving the same chuck off the
  pivot reports `workholdingPlacement`. 40 seeded pure-turn feeds match the
  analytic true-pivot inverse-time word. All sixteen square rough/finish fingerprints were
  re-captured for #1016 C2-F7, which shortens every one (the cutter centre now
  starts and ends one radius inside each stubbed end); the round fingerprints
  did not move then. #1045 slice D re-captures all 24 round fingerprints: the same pull-in now applies to a
  round bar's stubbed ends (a ring or pass on the band edge cut into the retained end), so every fixture's grid
  starts and ends one cutter radius in; the arithmetic, layers and posted words are otherwise unchanged.
- `squareRotaryProgramSafety.test.ts` — square-blank program safety on the
  **emitted text** (#1016 C2 M1 correction): a seeded property test (300
  programs, seed 1016) generates supplied paths with safe turns, constant-angle
  descents, A-only rapids whose endpoints agree while the controller is
  elsewhere, multiple operations, own/borrowed/reversed machines, mm/inch and
  header/operation-header/tool-change/footer templates that move Z. Each whole
  program is posted, then replayed by an independent modal interpreter written
  in the test (G0/G1/G2/G3, the machine's rotary word, Z, G20/G21, G90/G91):
  every accepted program's rotary changes must execute at or above the emitted
  travel height, and every refused program must carry a refusal code. The
  program's last angle in the text must be the last toolpath angle (no closing
  unwind). Focused cases pin the template Z-unknown rule, the restored
  whole-operation turning-feed precedence on a round bar, and the program
  ending on its own retract (#1091).

## Borrowed Y in gSender (#1297)

The gSender preset fixes the bar along X and uses `rotary.borrowedProgramWord: 'A'`.
The physical Y drive remains borrowed, and the planner suppresses its linear
coordinate. Omit the field to use the physical motor's letter. The preset
exports metric rotary programs. In gSender, Rotary Mode applies the rotary
calibration and **Use A-axis for grbl** must be off for A-to-Y streaming.

The G-code emitter escapes A- and Y-like text in semicolon and parenthesized
comments on this preset. This keeps the sender's detection and translation
from reading names, notes and inline comments as axis words. An executable
Y word refuses the export, identifying the rendered template field where available.

## The cross axis (#1156)

A bar program's cross coordinate — `Y` for a bar along X, `X` for a bar along
Y — used to be written on every motion block even though an Around program's
operations never leave the bar's centreline. gSender refuses such a file as
four-axis: it removes only `( … )` comments and then asks whether the whole
text matches an A word **and** a Y word anywhere, so one positioning line is
enough (Frank's busto-round rough carried 2,080 `Y0.0000` words and would not
load).

`crossAxisHeldByTouchOff` decides once per program that the axis is *held by
touch-off* — the operator zeroed it on the centreline and the program never
moves it — and returns `'x'`/`'y'` for the machine field to drop, or `null`.
All four conditions must hold, and if any fails the program's bytes are
exactly what they were before the rule:

1. `rotary.drive === 'own'`. The planner already suppresses linear motion on a
   borrowed motor's coordinate.
2. Bar stock, the program writes A, and it is not a manual-index Top/Bottom
   program (`planProgramSetup`'s `manualIndexAngle === null`).
3. Every move endpoint and drill-cycle point of every operation has a
   machine-frame cross coordinate that formats as the machine's own zero, and
   the export arc-fitting probe finds no run. An arc block writes both X and Y
   whatever the axis does (`emitArcLine`), and a point off the centreline is
   real cross travel the program must state. The two halves are independent: a
   real 5 mm circle moves the cross coordinate, so the format half decides it,
   but the fitter's 0.01 mm collinearity tolerance is coarser than the 0.001 mm
   format grid, so a circle of radius 0.0004 mm still fits as four arcs while
   every vertex formats as `0.000` — there the arc clause alone withholds the
   rule. Removing it would emit Y words on a program the rule would otherwise
   claim.
4. No template the program writes names the cross letter as an axis word, and
   none homes the machine with `G28`/`G30`. The scan covers the program header,
   the operation header, the tool change and its pause, the footer and the
   program end, plus the modal and rotary commands written into the same file;
   scanning more machine text can only withhold the rule. Each entry is read as
   physical lines (`; note\nG53 G0 Y0` names Y on its second line) and a home is
   read as a complete word (`G90G28`, `G028`, `G90G30`, `G28.1`), never a
   substring.

When it holds, the emitter omits the cross *word* from the blocks it writes —
the operation's first placement, the restart reposition after a tool change,
the rapid split and every feed move — while the coordinate stays in the plan.
That distinction is deliberate: dropping the coordinate from the plan also
dropped blocks that exist only because it moved by less than one format unit,
taking their X repetition with them. A drilling operation is expanded instead
of written as a canned cycle (a cycle writes its hole position as an X and a
Y). The operator's contract is the borrowed-motor one: zero the cross axis on
the bar's centreline and leave it there.

Since #1156 slice ny-b the header says that contract. A rule program gets one
line after `TOUCH OFF:` — `Y IS NOT WRITTEN: ZERO Y ON THE BAR'S CENTRELINE
AND LEAVE IT THERE`, `X` for a bar along Y — and its measured touch-off
sentence names only the along-bar distance (`X7 MM FROM THE LEFT END, Y ON THE
CENTRELINE`, or `23 MM FROM THE FRONT, X ON THE CENTRELINE` on a bar along Y)
instead of an `X… Y…` pair. gSender removes only `( … )` comments before its
axis test, so a `;` comment that spells `Y<digit>` or `Y <digit>` (or, on a
bar along Y, `X<digit>`) still marks the file four-axis; the wording avoids
all of them. User text — project, operation and tool names and setup notes —
is not sanitised and can still spell one; only the engine's own comments are
covered.

Two programs stay refused by gSender and are not regressions: a bar along **Y**
writes real travel on its Y word, and a manual-index Top/Bottom program needs
the cross axis. Neither ever satisfied the rule.

## Adding a dialect

1. Add its id to `OUTPUT_DIALECTS` in `types.ts`.
2. Write an emitter that calls `planProgramSequence`, `planOperationMotion`
   and `splitRapid` and returns a `PostProcessorResult`; add its case to
   `runPostProcessor`, and its events to
   `testBothDialectsWriteTheSameSequence`.
3. Write a motion parser returning `ParsedGcodeMotion`; add its case to
   `parseExportedMotion`. Use it as the round-trip oracle in the emitter tests.
4. Add the bundled definition, and decide what a build that predates the
   dialect would write for it (next section).
5. Give it wording in `src/components/export/exportDialectLabels.ts`; the
   record there does not compile until every dialect has some.

## What an `opensbp` definition uses

Read: `coordinateSystem`, `numberFormat`, `fileExtension`,
`motion.arcInterpolation`. Not read: every G-code command word, template,
comment marker, tool-change, canned-cycle, coolant and program-end field. The
schema still requires those, so `shopbot.json` fills them in — with
comment-prefixed words (`' G1`) and `modalMotion: false`. That is deliberate.
A build older than `outputDialect` drops the field and exports through the
G-code path; with these values it writes a file of SBP comments ending in
`END` rather than G-code under a `.sbp` name. `opensbpEmitter.test.ts` holds
that property (`testOlderBuildWritesNoMotion`); do not "tidy" the words.

The machine editor does not show those fields for an `opensbp` machine
(`MachineDefinitionEditorDialog`): editing them would change nothing. The
fields it does read are reachable under Advanced.

## Checks

- `npm test` runs every `*.test.ts` here.
- `npm run check:gcode` runs real controller parsers over a G-code corpus
  (`scripts/gcode-conformance/`). It covers G-code definitions only: there is
  no ShopBot interpreter to run, so SBP relies on the round-trip tests. Since
  #983 it also holds the generated Grbl plasma programs
  (`grbl-plasma-*` in `CORPUS`, built from `src/test/plasmaExportFixtures.ts`)
  and the sequence verdict in `scripts/gcode-conformance/grbl-plasma/`.
- `npm run check:gcode:qtplasmac` runs plasma programs through LinuxCNC's
  QtPlasmaC simulator in a container
  (`scripts/gcode-conformance/qtplasmac/`, #954). It holds hand-written
  reference programs and, since #959, the exported twin of each
  (`EXPORTED_CASES`, built from `src/test/plasmaExportFixtures.ts`).
