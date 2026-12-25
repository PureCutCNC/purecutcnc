# INDEX — src/

Application source. React + TypeScript + Zustand. Tauri-wrapped for desktop.

## Entry points
- `main.tsx` — React root, bootstraps the app
- `App.tsx` — top-level layout and routing between sketch / 3D / simulation views
- `App.css`, `index.css` — global styles

## Subfolders
- [app/](app/) — app-level orchestration hooks, including `useToolpathGeneration` and `useModelPlacementCommands` for the imported-model placement and Lay flat entry points
- [store/](store/INDEX.md) — Zustand state (the single source of truth for projects). **All mutations go through here.**
- [engine/](engine/INDEX.md) — pure-logic CAM core: toolpaths, G-code, simulation, CSG, mesh import
- [components/](components/INDEX.md) — React UI (canvas, viewport3d, simulation, panels)
- [import/](import/INDEX.md) — DXF / SVG / STL / OBJ / STEP importers that normalize into `.camj` (STEP is tessellated by Open CASCADE in a worker); `camj.ts` adds partial-import (merge selected folders from another `.camj` into the current project)
- [postProcessorConverter/](postProcessorConverter/INDEX.md) — standalone CLI that converts external CAM post-processor files into a `MachineDefinition` JSON plus a conversion report
- [text/](text/) — text-to-geometry (font → machinable paths); `index.ts` is the public API, `fontData.ts` the typed font-parse seam, and `outlineContours.ts` removes self-intersection slivers before profiles reach downstream consumers. `baseline.ts` bends a straight run onto an arc or a guide path (issue #671) — one similarity transform per glyph, so letterforms are never sheared. `stencilBridges.ts` joins enclosed holes to the outside with strips of a set width (issue #1242); it takes plain contours, so other shapes can reuse it
- [cannedShapes/](cannedShapes/INDEX.md) — canned-shape model (issue #1112): a definition stores a shape kind and JSON parameters and generates its outlines on read, with the same Add/Subtract nesting rule as Text. Slices D–G extend it by exporting a generator and appending it to `generators/index.ts`
- [geometry/](geometry/INDEX.md) — layer-neutral pure profile primitives (`clonePoint`, `translatePoint`, `transformProfile`, `translateProfile`, `cloneProfile`) shared by the store and `text/` so neither depends on the other
- [sketch/](sketch/) — sketch geometry helpers (segment math, profile ops, visible-scene bounds in `sceneBounds.ts`, gear profile generation, arc-text placement gesture in `textPlacement.ts`)
- [hooks/](hooks/INDEX.md) — shared cross-cutting React hooks (`useStableEvent`, `useWindowEvent`/`useEventListener`)
- [i18n/](i18n/INDEX.md) — typed localization layer: English-fallback catalogs (en, zh-CN), custom language packs, locale persistence/detection, and the `useI18n()` React binding
- [theme/](theme/INDEX.md) — app-local Dark/Light/System appearance state plus typed canvas and Three.js palettes
- [machine/](machine/INDEX.md) — app-local machine library: bundled definitions from the build plus a persistent **My Machines** list; a project embeds only its selected snapshot
- [commands/](commands/INDEX.md) — shared desktop/tablet command descriptors and store-backed command predicates
- [types/](types/) — core data model. `project.ts` is the canonical `.camj` schema; `barStock.ts` adds the shape-agnostic bar geometry beside the round helpers — the square blank (`squareStock`, `normalizeSquareStock`) and `barCentre`/`barLength`/`barPivotZ`/`barInscribedRadius`/`barMaxRadius`/`barSurfaceRadius` (#1016 C2-S1)
- `types/profileSelfIntersection.test.ts` — checks the sampled edge sweep in `profileHasSelfIntersection` against the original all-pairs check and exercises dense contours (#1443)
- [utils/](utils/) — units, analytics, icons, version, misc helpers
- [platform/](platform/) — platform abstraction (web vs Tauri), including touch-only `.camj.json` save compatibility, desktop integration, feature clipboard helpers (a paste onto a square blank's Around sheet is refused before its history transaction opens, #1016 C2-U1), and hidden-iframe HTML printing (`printDocument.ts`)
- `styles/live-filter.css` — shared filter icon, search field and result count for the tree and Properties (#1439).
- `styles/properties.css` — Properties group layout, responsive column breaks, scroll buttons and operation generation status (#1435).
- [styles/](styles/) — shared CSS (incl. `tablet.css` for touch UX `model-recognition.css` for the Find pockets and holes dialog, `verify.css` for the simulation viewport's Verify panel (#1269), and `face.css` for the Top / Bottom face switch, banner, tree layers, depth fields and CAM setup sections/dialogs)
- [assets/](assets/) — editable per-icon SVG sources in `icons/` (see `icons/README.md`), including the dedicated Tools toolbar icons `tool-add`, `tool-library-import`, and `tool-library-export`; fonts, etc.
- [test/](test/INDEX.md) — shared helpers for constructing strict current-format test projects

## Loose files
- `pointRoundoverGeometry.ts` — the on-axis roundover section, its radius at cutting height, and validation for stored cutter profiles.
- `bowlTrayGeometry.ts` — shared dimensions and cutting-edge section for the Bowl / tray bit (#1286).
- `taperedBallGeometry.ts` — shared profile geometry, C1 tangency, reach, and validation for tapered ball endmills (`tapered_ball_endmill`); `taperedBallGeometry.test.ts` covers tangency, inverse reach, and boundary checks.
- `toolPolicy.ts` — new plasma defaults, missing-field migration, operation/tool family guards and equality (issue #955); `plasmaTool.test.ts` covers defaults/library, persistence/units, creation/import/history, generation and cutter-only readers
- `toolNumbers.ts` — explicit cutter numbers, positional defaults and collision detection shared by Tools and export
- `toolPresets.ts` — cutting preset fields, validation, and comparison for tool definitions. `toolPresets.test.ts` checks persistence, explicit application and posted output.
- `toolLibrary.ts` — bundled tool definitions and strict validation and serialization of native Tool Library JSON files
- `toolLibrary.test.ts` — bundled entry and V-bit depth checks, native JSON round trips for metric and imperial tools, and rejected custom-file inputs

## Conventions
- Strict TS, no `any`. See `types/project.ts` for canonical data shapes.
- 2D internal coords have Y growing downward; G-code export inverts to Cartesian. See [ARCHITECTURE.md §8](../ARCHITECTURE.md).
- Use `utils/units.ts` for mm/inch conversions — never hardcode unit math.
