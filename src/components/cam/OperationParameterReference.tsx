/**
 * Copyright 2026 Franja (Frank) Povazanj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { ReactNode } from 'react'
import { camT } from './camI18n'
import { type OperationParamRefKind, operationParamRefLabel } from './operationParamRefData'

// All diagrams are drawn on a shared 58×34 stage and normalized to fill roughly
// x∈[6,52], y∈[5,29] so every icon carries a consistent visual weight.
function OpParamRefFrame({
  children,
  label,
  note,
}: {
  children: ReactNode
  label: string
  note?: string
}) {
  const diagram = (
    <svg
      className="op-param-ref"
      viewBox="0 0 58 34"
      role="img"
      aria-label={label}
      focusable="false"
    >
      {children}
    </svg>
  )
  // A note names a limit the picture cannot draw (issue #1112 decision 8.16).
  // It rides with the picture in the same grid cell, so it moves with it.
  if (!note) return diagram
  return (
    <span className="op-param-ref-block">
      {diagram}
      <span className="op-param-ref-note">{note}</span>
    </span>
  )
}

/**
 * Small schematic reference diagram for an operation parameter, shown in the
 * third column of the operation properties panel. Mirrors the gear creation
 * reference column and reuses its `gear-reference__*` SVG element classes.
 *
 * For parameters backed by a dropdown, pass the current selection as `variant`
 * so the diagram reflects the chosen value (e.g. offset vs parallel pattern,
 * climb vs conventional cut direction).
 */
export function OperationParameterReference({
  kind,
  variant,
}: {
  kind: OperationParamRefKind
  variant?: string
}) {
  const label = operationParamRefLabel(kind)

  switch (kind) {
    case 'stepdown':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 5H52V29H6Z" />
          <path className="gear-reference__guide" d="M6 13H52M6 21H52" />
          <path className="gear-reference__accent" d="M47 6V12" />
          <path className="gear-reference__accent-fill" d="M47 5l-2.4 3.3h4.8zM47 13l-2.4-3.3h4.8z" />
        </OpParamRefFrame>
      )

    case 'scallopHeight':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M7 10C10 21 13 27 18 27S26 21 29 10M29 10C32 21 35 27 40 27S48 21 51 10" />
          <path className="gear-reference__guide" d="M18 27H40" strokeDasharray="2 2" />
          <path className="gear-reference__accent" d="M25 20Q27 15 29 10Q31 15 33 20M29 16v6" />
          <path className="gear-reference__accent-fill" d="M29 12l-2.3 4h4.6zM29 26l-2.3-4h4.6z" />
        </OpParamRefFrame>
      )

    case 'stepover':
      return (
        <OpParamRefFrame label={label}>
          <circle className="gear-reference__guide" cx="20" cy="17" r="10" />
          <circle className="gear-reference__outline" cx="38" cy="17" r="10" />
          <circle className="gear-reference__outline" cx="20" cy="17" r="10" />
          <path className="gear-reference__accent" d="M24 17h10" />
          <path className="gear-reference__accent-fill" d="M20 17l3.3-2.4v4.8zM38 17l-3.3-2.4v4.8z" />
        </OpParamRefFrame>
      )

    case 'edgeStrategy': {
      // Both variants share the retained wall so the difference reads as the
      // motion above it, not as two unrelated pictures.
      if (variant === 'trochoidal') {
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M6 27h46" />
            {[13, 21, 29, 37, 45].map((cx) => (
              <circle key={cx} className="gear-reference__guide" cx={cx} cy="15" r="6" />
            ))}
            <path className="gear-reference__accent" d="M10 15h34" />
            <path className="gear-reference__accent-fill" d="M46 15l-4.5-2.7v5.4z" />
          </OpParamRefFrame>
        )
      }
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 27h46" />
          <path className="gear-reference__guide" d="M6 15h46" />
          <path className="gear-reference__accent" d="M10 15h34" />
          <path className="gear-reference__accent-fill" d="M46 15l-4.5-2.7v5.4z" />
        </OpParamRefFrame>
      )
    }

    case 'trochoidalCutWidth':
      // The channel the orbit sweeps, measured across — not the cutter.
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 29h46" />
          <path className="gear-reference__guide" d="M6 9h46" strokeDasharray="2 2" />
          <path className="gear-reference__guide" d="M6 25h46" strokeDasharray="2 2" />
          <circle className="gear-reference__outline" cx="21" cy="17" r="8" />
          <path className="gear-reference__accent" d="M44 11v12" />
          <path className="gear-reference__accent-fill" d="M44 9l-2.6 3.6h5.2zM44 25l-2.6-3.6h5.2z" />
        </OpParamRefFrame>
      )

    case 'trochoidalAdvance':
      // Centre-to-centre distance between one orbit and the next.
      return (
        <OpParamRefFrame label={label}>
          <circle className="gear-reference__guide" cx="22" cy="17" r="9" />
          <circle className="gear-reference__outline" cx="31" cy="17" r="9" />
          <path className="gear-reference__accent" d="M22 17h9" />
          <path className="gear-reference__accent-fill" d="M22 17l3.3-2.4v4.8zM31 17l-3.3-2.4v4.8z" />
        </OpParamRefFrame>
      )

    case 'maxDepth':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 6H52V28H6Z" />
          <path className="gear-reference__guide" d="M6 10H52" />
          <path className="gear-reference__accent" d="M47 6v22" />
          <path className="gear-reference__accent-fill" d="M47 4l-2.6 3.6h5.2zM47 30l-2.6-3.6h5.2z" />
        </OpParamRefFrame>
      )

    case 'retractHeight':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 20H52V28H6Z" />
          <path className="gear-reference__guide" d="M6 6h46" strokeDasharray="2 2" />
          <path className="gear-reference__accent" d="M47 7v12" />
          <path className="gear-reference__accent-fill" d="M47 5l-2.6 3.6h5.2zM47 20l-2.6-3.6h5.2z" />
        </OpParamRefFrame>
      )

    case 'peckDepth':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M18 5v23M40 5v23" />
          <path className="gear-reference__guide" d="M18 5h22" />
          <path className="gear-reference__guide" d="M18 13h22M18 21h22" />
          <path className="gear-reference__accent" d="M29 6v6" />
          <path className="gear-reference__accent-fill" d="M29 5l-2.2 3h4.4zM29 13l-2.2-3h4.4z" />
        </OpParamRefFrame>
      )

    case 'feed':
      return (
        <OpParamRefFrame label={label}>
          <circle className="gear-reference__outline" cx="17" cy="17" r="9" />
          <path className="gear-reference__guide" d="M6 28h46" />
          <path className="gear-reference__accent" d="M28 17h20" />
          <path className="gear-reference__accent-fill" d="M50 17l-5-3v6z" />
        </OpParamRefFrame>
      )

    case 'plungeFeed':
      // An endmill (tool) plunging straight down into the stock.
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 24H52V30H6Z" />
          <path className="gear-reference__outline" d="M22 4h12v15h-12z" />
          <path className="gear-reference__guide" d="M26 6v12M30 6v12" />
          <path className="gear-reference__accent" d="M44 6v15" />
          <path className="gear-reference__accent-fill" d="M44 23l-3-5h6z" />
        </OpParamRefFrame>
      )

    case 'entryStrategy': {
      if (variant === 'helix') {
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M6 27h46" />
            <path className="gear-reference__guide" d="M29 5v20" />
            <path className="gear-reference__accent" d="M17 11c0-4 24-4 24 0s-24 4-24 0 24-4 24 0v10" />
            <path className="gear-reference__accent-fill" d="M41 24l-3-5h6z" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'ramp') {
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M6 27h46" />
            <path className="gear-reference__guide" d="M11 7h36" />
            <path className="gear-reference__accent" d="M12 8l34 17" />
            <path className="gear-reference__accent-fill" d="M48 26l-5.8.3 2.7-5.1z" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'continuous_ramp') {
        // Sloped laps all the way round the part, and a flat one at the bottom.
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M14 4h30v24h-30z" />
            <path className="gear-reference__guide" d="M44 9L14 12M44 15L14 18" />
            <path className="gear-reference__accent" d="M14 6l30 3M14 12l30 3M14 18l30 6H14" />
            <path className="gear-reference__accent-fill" d="M9 24l5.5-3.2v6.4z" />
          </OpParamRefFrame>
        )
      }
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 27h46" />
          <path className="gear-reference__guide" d="M29 5v17" />
          <path className="gear-reference__accent" d="M29 5v16" />
          <path className="gear-reference__accent-fill" d="M29 25l-3.2-5.5h6.4z" />
        </OpParamRefFrame>
      )
    }

    case 'entryRampAngle':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M7 27h44" />
          <path className="gear-reference__accent" d="M10 26L46 8" />
          <path className="gear-reference__guide" d="M20 26a10 10 0 0 0-1.1-4.5" />
          <path className="gear-reference__accent-fill" d="M48 7l-3.2 5.1-2.7-5.2z" />
        </OpParamRefFrame>
      )

    case 'xyLeadStrategy': {
      if (variant === 'arc') {
        // The ring (outline), the staging point the descent lands on (guide
        // cross), and the S that carries the cutter from one to the other.
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M20 5H52V29H20" />
            <path className="gear-reference__guide" d="M7 14v6M4 17h6" />
            <path className="gear-reference__accent" d="M7 17c7 0 6-9 13-9" />
            <path className="gear-reference__accent-fill" d="M22 8l-5 2.6V5.4z" />
          </OpParamRefFrame>
        )
      }
      // Direct: the descent lands on the ring start and cutting begins there.
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M20 5H52V29H20" />
          <path className="gear-reference__guide" d="M20 3v6M17 6h6" />
          <path className="gear-reference__accent" d="M7 6h9" />
          <path className="gear-reference__accent-fill" d="M20 6l-5 2.6V3.4z" />
        </OpParamRefFrame>
      )
    }

    case 'entryHelixDiameter':
      return (
        <OpParamRefFrame label={label}>
          <ellipse className="gear-reference__outline" cx="29" cy="17" rx="18" ry="10" />
          <ellipse className="gear-reference__guide" cx="29" cy="17" rx="7" ry="4" />
          <path className="gear-reference__accent" d="M12 17h34" />
          <path className="gear-reference__accent-fill" d="M10 17l4-2.7v5.4zM48 17l-4-2.7v5.4z" />
        </OpParamRefFrame>
      )

    case 'slotFeed':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__guide" d="M6 9v16h46V9z" />
          <circle className="gear-reference__outline" cx="26" cy="17" r="8" />
          <path className="gear-reference__accent" d="M35 17h13" />
          <path className="gear-reference__accent-fill" d="M50 17l-5-3v6z" />
        </OpParamRefFrame>
      )

    case 'engagementMode': {
      // The two modes differ in when the reduction applies: only while the
      // cutter runs a full-width slot, or scaled by the arc of the cutter that
      // is actually buried in the material.
      if (variant === 'engagement') {
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__guide" d="M6 6h13v22H6z" />
            <circle className="gear-reference__outline" cx="24" cy="17" r="9" />
            <path className="gear-reference__accent" d="M19 9.5a9 9 0 0 0 0 15" />
            <path className="gear-reference__accent" d="M35 17h9" />
            <path className="gear-reference__accent-fill" d="M46 17l-4-2.4v4.8z" />
          </OpParamRefFrame>
        )
      }
      // slots_only (default): the cutter runs between both slot walls, so
      // its whole leading half is buried; the same short feed arrow as above.
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 8h27M6 26h27" />
          <circle className="gear-reference__outline" cx="24" cy="17" r="9" />
          <path className="gear-reference__accent" d="M24 8a9 9 0 0 1 0 18" />
          <path className="gear-reference__accent" d="M35 17h9" />
          <path className="gear-reference__accent-fill" d="M46 17l-4-2.4v4.8z" />
        </OpParamRefFrame>
      )
    }

    case 'rpm':
      return (
        <OpParamRefFrame label={label}>
          <circle className="gear-reference__outline" cx="28" cy="17" r="11" />
          <path className="gear-reference__guide" d="M28 3v4M28 27v4M13 17h4M39 17h4" />
          <path className="gear-reference__accent" d="M37 8A13 13 0 0 1 40 23" />
          <path className="gear-reference__accent-fill" d="M41 24l-2.4-5 5 .2z" />
        </OpParamRefFrame>
      )

    case 'dwell':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M18 5v20M38 5v20" />
          <path className="gear-reference__guide" d="M18 5h20" />
          <path className="gear-reference__accent" d="M28 6v16" />
          <path className="gear-reference__accent-fill" d="M28 24l-2.6-4.5h5.2z" />
          <circle className="gear-reference__accent" cx="46" cy="11" r="4.5" />
          <path className="gear-reference__accent" d="M46 11v-3M46 11l2.2 1.3" />
        </OpParamRefFrame>
      )

    case 'cutDirection': {
      const climb = variant === 'climb'
      return (
        <OpParamRefFrame label={label}>
          <rect className="gear-reference__outline" x="13" y="10" width="32" height="18" rx="2" />
          {/* Tool travel along the outside of the top edge. With a clockwise
              (M3) spindle, climb goes clockwise around the part: rightward here. */}
          {climb ? (
            <>
              <path className="gear-reference__accent" d="M18 6h22" />
              <path className="gear-reference__accent-fill" d="M40 6l-4.5-2.7v5.4z" />
            </>
          ) : (
            <>
              <path className="gear-reference__accent" d="M40 6H18" />
              <path className="gear-reference__accent-fill" d="M18 6l4.5-2.7v5.4z" />
            </>
          )}
        </OpParamRefFrame>
      )
    }

    case 'pattern': {
      if (variant === 'parallel') {
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M6 5h46v24H6z" />
            <path className="gear-reference__accent" d="M11 10h36M11 17h36M11 24h36" />
            <path className="gear-reference__guide" d="M47 10v7M11 17v7" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'seeded_offset') {
        // Concentric circles at the seed, then the ring family blending out
        // to the wall — the two phases, in one picture.
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M6 5h46v24H6z" />
            <path className="gear-reference__guide" d="M12 10h34v14H12z" />
            <circle className="gear-reference__accent" cx="24" cy="17" r="3.5" />
            <circle className="gear-reference__accent" cx="24" cy="17" r="6.5" />
            <circle className="gear-reference__accent-fill" cx="24" cy="17" r="1.2" />
            <path className="gear-reference__accent" d="M15 27a10.5 10.5 0 0 1 0-20h20a10.5 10.5 0 0 1 0 20z" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'constant_scallop') {
        // Passes that follow the boundary inward at an even spacing measured
        // along the surface — the level sets of a distance field, not rings at
        // constant Z and not scanlines.
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M6 5h46v24H6z" />
            <rect className="gear-reference__accent" x="11" y="10" width="36" height="14" rx="6" />
            <rect className="gear-reference__accent" x="15" y="14" width="28" height="6" rx="3" />
            <path className="gear-reference__accent" d="M19 17h20" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'waterline') {
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M6 5h46v24H6z" />
            <path className="gear-reference__accent" d="M29 17m-11 0a11 9 0 1 0 22 0a11 9 0 1 0-22 0" />
            <path className="gear-reference__accent" d="M29 17m-6 0a6 5 0 1 0 12 0a6 5 0 1 0-12 0" />
            <circle className="gear-reference__accent-fill" cx="29" cy="17" r="1.5" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'trochoidal') {
        // Small overlapping orbits walking along a channel, instead of rings
        // that follow the pocket wall.
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M6 5h46v24H6z" />
            <path className="gear-reference__guide" d="M11 11.5h36M11 22.5h36" />
            {[17, 23, 29, 35, 41].map((cx) => (
              <circle key={cx} className="gear-reference__accent" cx={cx} cy="17" r="4.5" />
            ))}
          </OpParamRefFrame>
        )
      }
      // offset (default)
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 5h46v24H6z" />
          <path className="gear-reference__accent" d="M12 10h34v14H12z" />
          <path className="gear-reference__guide" d="M20 15h18v4H20z" />
        </OpParamRefFrame>
      )
    }

    case 'machiningOrder': {
      const featureFirst = variant === 'feature_first'
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__guide" d="M8 6h19v22H8zM31 6h19v22H31z" />
          <path className="gear-reference__guide" d="M8 17h19M31 17h19" />
          {featureFirst ? (
            <>
              <path className="gear-reference__accent" d="M17 9v9" />
              <path className="gear-reference__accent-fill" d="M17 20l-2.4-4.2h4.8z" />
              <path className="gear-reference__accent" d="M28 13h5" />
              <path className="gear-reference__accent-fill" d="M34 13l-3.5-2.2v4.4z" />
            </>
          ) : (
            <>
              <path className="gear-reference__accent" d="M11 12h27" />
              <path className="gear-reference__accent-fill" d="M41 12l-3.5-2.2v4.4z" />
              <path className="gear-reference__accent" d="M11 22h27" />
              <path className="gear-reference__accent-fill" d="M41 22l-3.5-2.2v4.4z" />
            </>
          )}
        </OpParamRefFrame>
      )
    }

    case 'movesBetweenCuts':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__guide" d="M6 12h10v15h26V12h10" />
          {variant === 'full_retract' ? (
            <path className="gear-reference__accent" d="M22 25V6h14v13" />
          ) : (
            <path className="gear-reference__accent" d="M20 23h13" />
          )}
          <path className="gear-reference__accent-fill" d={variant === 'full_retract' ? 'M36 24l-2.4-4.2h4.8z' : 'M38 23l-3.5-2.2v4.4z'} />
        </OpParamRefFrame>
      )

    case 'rasterAngle':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 5h46v24H6z" />
          <path className="gear-reference__guide" d="M6 17h46" />
          <path className="gear-reference__accent" d="M13 27l17-21M22 27l17-21M31 27l17-21" />
          <path className="gear-reference__accent-fill" d="M46 8l-1.6-2.6 3.1-.5z" />
          {/* The angle, measured from the X axis. */}
          <path className="gear-reference__accent" d="M38.1 17A8 8 0 0 0 35.1 10.8" />
        </OpParamRefFrame>
      )

    case 'cornerRelief': {
      // Two pocket walls meeting at a corner (outline), the tool-centre path one
      // cutter radius inside them (guide), and the cutter where the relief
      // excursion ends (accent). Every position here is the real geometry at a
      // 90° corner with r = 6: the path corner sits at (r, r) from the wall
      // corner, a dogbone ends r along the bisector, a T-bone r along a wall.
      const walls = <path className="gear-reference__outline" d="M14 5V26H50" />
      const toolPath = <path className="gear-reference__guide" d="M20 5V20H50" />

      if (variant === 'dogbone') {
        return (
          <OpParamRefFrame label={label}>
            {walls}
            {toolPath}
            <circle className="gear-reference__accent" cx="18.24" cy="21.76" r="6" />
            <path className="gear-reference__accent" d="M20 20L18.24 21.76" />
          </OpParamRefFrame>
        )
      }
      if (variant === 't_bone') {
        return (
          <OpParamRefFrame label={label}>
            {walls}
            {toolPath}
            <circle className="gear-reference__accent" cx="20" cy="26" r="6" />
            <path className="gear-reference__accent" d="M20 20V26" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'longest_edge') {
        // Drawn on a corner whose upright wall is the longer one, because that
        // is the whole difference from a plain T-bone: the slot goes there.
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M14 5V26H34" />
            <path className="gear-reference__guide" d="M20 5V20H34" />
            <circle className="gear-reference__accent" cx="14" cy="20" r="6" />
            <path className="gear-reference__accent" d="M20 20H14" />
          </OpParamRefFrame>
        )
      }
      // none — the stock a plain corner leaves behind
      return (
        <OpParamRefFrame label={label}>
          {walls}
          {toolPath}
          <path className="gear-reference__accent-fill" d="M14 26h4.5v-4.5H14z" />
        </OpParamRefFrame>
      )
    }

    // A pocket in section; the finish pass runs just inside the face it cleans.
    case 'finishWalls':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 7h10v20h26V7h10" />
          <path className="gear-reference__accent" d="M19 8.5v16M39 8.5v16" />
        </OpParamRefFrame>
      )

    case 'finishFloor':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 7h10v20h26V7h10" />
          <path className="gear-reference__accent" d="M19 24h20" />
        </OpParamRefFrame>
      )

    case 'stockRadial': {
      // Same field, same name: on a rotary operation the wall to clear away is
      // the bar's circumference, so the leave is measured across a radial
      // cross-section instead of between pocket walls (#1112 decision 7.10).
      // On Around those walls are radial rather than the pocket's upright ones,
      // and the pocket's picture says so (decision 8.16).
      if (variant === 'rotary') {
        return (
          <OpParamRefFrame label={label} note={camT('cam.paramRef.stockRadialNote')}>
            <path className="gear-reference__guide" d="M29 17m-12 0a12 11 0 1 0 24 0a12 11 0 1 0-24 0" />
            <path className="gear-reference__outline" d="M29 17m-7 0a7 6 0 1 0 14 0a7 6 0 1 0-14 0" />
            <path className="gear-reference__accent" d="M29 10.9v-4.5" />
            <path className="gear-reference__accent-fill" d="M29 6l-1.7 2.5h3.4zM29 11l-1.7-2.5h3.4z" />
          </OpParamRefFrame>
        )
      }
      // A pocket wrapped onto the Around sheet keeps its wall picture, but the
      // sheet cannot show the walls turning toward the axis, so the limit note
      // rides with it (decision 8.16). A Top or Bottom pocket gets neither.
      return (
        <OpParamRefFrame
          label={label}
          note={variant === 'around' ? camT('cam.paramRef.stockRadialNote') : undefined}
        >
          <path className="gear-reference__guide" d="M8 7h42v20H8z" />
          <path className="gear-reference__outline" d="M14 12h24v10H14z" />
          <path className="gear-reference__accent" d="M39 17h10" />
          <path className="gear-reference__accent-fill" d="M38 17l3-2.2v4.4zM50 17l-3-2.2v4.4z" />
        </OpParamRefFrame>
      )
    }

    case 'passes': {
      // Rotary rough/finish runs one of two ways (#1045). Along: the pass runs
      // the length of the bar, then the cutter steps around it. Around: the bar
      // turns under the cutter at one position, then the cutter steps along
      // (#1112 decision 7.9). The bar is the side view every rotary picture
      // uses; the two variants share it so the difference reads as the motion.
      // `data-arrow` names the signature arrow of each picture so a test can
      // assert the along picture is longitudinal and the around one rotational
      // instead of merely accepting two different drawings.
      const bar = <path className="gear-reference__outline" d="M6 9h46v16H6z" />
      const centre = <path className="gear-reference__guide" d="M6 17h46" />
      if (variant === 'around') {
        return (
          <OpParamRefFrame label={label}>
            {bar}
            {centre}
            <path className="gear-reference__guide" d="M31 10.5v13M43 10.5v13" />
            <path
              className="gear-reference__accent"
              data-arrow="around-bar"
              d="M18 11.5c3.7 0 6.5 2.5 6.5 5.5s-2.8 5.5-6.5 5.5"
            />
            <path className="gear-reference__accent-fill" d="M16 22.5l3-2.3v4.6z" />
            <path className="gear-reference__accent" d="M27 27.5h11" />
            <path className="gear-reference__accent-fill" d="M40 27.5l-3.4-2.3v4.6z" />
          </OpParamRefFrame>
        )
      }
      return (
        <OpParamRefFrame label={label}>
          {bar}
          {centre}
          <path className="gear-reference__guide" d="M10 12.5h36M10 21.5h36" />
          <path className="gear-reference__accent" data-arrow="along-bar" d="M12 17h24" />
          <path className="gear-reference__accent-fill" d="M38 17l-3.4-2.3v4.6z" />
          <path className="gear-reference__accent" d="M47 12.5v9" />
          <path className="gear-reference__accent-fill" d="M47 10.5l-2.2 3h4.4zM47 23.5l-2.2-3h4.4z" />
        </OpParamRefFrame>
      )
    }

    case 'rotaryChuckSupport':
      // The bar side view the Passes picture uses, held in the chuck jaws on
      // the left. The finished shape (guide) stops short of the jaws; the
      // dimension is the full-diameter length left between them.
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M3 4h4v26H3z" />
          <path className="gear-reference__outline" d="M7 6.5h6v3.5H7zM7 24h6v3.5H7z" />
          <path className="gear-reference__outline" d="M13 10h41v14H13z" />
          <path className="gear-reference__guide" d="M13 17h41" />
          <path className="gear-reference__guide" d="M25 13h25v8H25z" />
          <path className="gear-reference__guide" d="M25 3v7" />
          <path className="gear-reference__accent" d="M15.5 5h7" />
          <path className="gear-reference__accent-fill" d="M13 5l3.3-2.4v4.8zM25 5l-3.3-2.4v4.8z" />
        </OpParamRefFrame>
      )

    case 'rotaryTailSupport':
      // The mirror of the chuck end: the tailstock centre points into the
      // right-hand end of the bar, and the dimension is the length left there.
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M4 10h41v14H4z" />
          <path className="gear-reference__guide" d="M4 17h41" />
          <path className="gear-reference__outline" d="M45 17l5-4.5v9z" />
          <path className="gear-reference__outline" d="M50 11h5v12h-5z" />
          <path className="gear-reference__guide" d="M8 13h25v8H8z" />
          <path className="gear-reference__guide" d="M33 3v7" />
          <path className="gear-reference__accent" d="M35.5 5h7" />
          <path className="gear-reference__accent-fill" d="M33 5l3.3-2.4v4.8zM45 5l-3.3-2.4v4.8z" />
        </OpParamRefFrame>
      )

    case 'stockAxial':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 5H52V29H6Z" />
          <path className="gear-reference__guide" d="M6 22H52" />
          <path className="gear-reference__accent" d="M10 25.5h34" />
          <path className="gear-reference__accent" d="M47 22v7" />
          <path className="gear-reference__accent-fill" d="M47 22l-2 3h4zM47 29l-2-3h4z" />
        </OpParamRefFrame>
      )

    case 'adaptiveSpacing':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__guide" d="M29 17m-11 0a11 10 0 1 0 22 0a11 10 0 1 0-22 0" />
          <path className="gear-reference__outline" d="M29 17m-7 0a7 6 0 1 0 14 0a7 6 0 1 0-14 0" />
          <path className="gear-reference__guide" d="M29 17m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0" />
          <path className="gear-reference__accent" d="M31 5v7" />
          <path className="gear-reference__accent-fill" d="M31 4l-2.2 3h4.4zM31 13l-2.2-3h4.4z" />
        </OpParamRefFrame>
      )

    case 'adaptiveRefinement':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__guide" d="M6 29L29 6L52 29" />
          <path className="gear-reference__guide" d="M6 29h46" />
          <path className="gear-reference__accent" d="M12 29l4.5-6.5M17 29l4-6.5M22 29l4.5-6.5M27 29l4-6.5" />
          <path className="gear-reference__accent" d="M31 29l4-6.5M36 29l4.5-6.5M41 29l4-6.5M46 29l4.5-6.5" />
        </OpParamRefFrame>
      )

    case 'maxRings':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__guide" d="M29 17m-12 0a12 11 0 1 0 24 0a12 11 0 1 0-24 0" />
          <path className="gear-reference__guide" d="M29 17m-7.5 0a7.5 6.5 0 1 0 15 0a7.5 6.5 0 1 0-15 0" />
          <path className="gear-reference__guide" d="M29 17m-3 0a3 2.5 0 1 0 6 0a3 2.5 0 1 0-6 0" />
          <path className="gear-reference__accent" d="M21 6c-3.5 3-3.5 19 0 22" />
          <path className="gear-reference__accent" d="M37 6c3.5 3 3.5 19 0 22" />
          <path className="gear-reference__accent-fill" d="M21 5l-2.6 3.6h5.2z" />
        </OpParamRefFrame>
      )

    case 'drillType': {
      const hole = (
        <>
          <path className="gear-reference__outline" d="M18 4v24M40 4v24" />
          <path className="gear-reference__guide" d="M18 4h22" />
        </>
      )
      if (variant === 'peck') {
        return (
          <OpParamRefFrame label={label}>
            {hole}
            <path className="gear-reference__accent" d="M29 5v5M29 12v5M29 19v4" />
            <path className="gear-reference__accent-fill" d="M29 26l-2.6-4.5h5.2z" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'chip_breaking') {
        return (
          <OpParamRefFrame label={label}>
            {hole}
            <path className="gear-reference__accent" d="M29 5v4M29 11v3M29 16v3M29 21v3" />
            <path className="gear-reference__accent-fill" d="M29 26l-2.6-4.5h5.2z" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'dwell') {
        return (
          <OpParamRefFrame label={label}>
            {hole}
            <path className="gear-reference__accent" d="M29 5v16" />
            <path className="gear-reference__accent-fill" d="M29 26l-2.6-4.5h5.2z" />
            <circle className="gear-reference__accent" cx="46" cy="10" r="4.5" />
            <path className="gear-reference__accent" d="M46 10v-3M46 10l2.2 1.3" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'helical') {
        return (
          <OpParamRefFrame label={label}>
            {hole}
            <path className="gear-reference__accent" d="M29 5c0 2 6 1 6 3s-6 1-6 3 6 1 6 3-6 1-6 3" />
            <path className="gear-reference__accent-fill" d="M29 26l-2.6-4.5h5.2z" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'countersink') {
        // The cone seat sits on top of the existing hole; the plunge stops at
        // the tip depth rather than running through the part.
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__outline" d="M12 5h34" />
            <path className="gear-reference__outline" d="M12 5l11 9v14M46 5l-11 9v14" />
            <path className="gear-reference__accent" d="M29 5v9" />
            <path className="gear-reference__accent-fill" d="M29 17l-2.6-4.5h5.2z" />
          </OpParamRefFrame>
        )
      }
      // simple (default)
      return (
        <OpParamRefFrame label={label}>
          {hole}
          <path className="gear-reference__accent" d="M29 5v16" />
          <path className="gear-reference__accent-fill" d="M29 26l-2.6-4.5h5.2z" />
        </OpParamRefFrame>
      )
    }

    case 'countersinkDiameter':
      // The measured dimension is the mouth across the top of the cone — the
      // finished diameter a screw head seats into — not the depth below it.
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 7h46" />
          <path className="gear-reference__outline" d="M18 7l11 9v13M40 7l-11 9v13" />
          <path className="gear-reference__accent" d="M19 4h20" />
          <path className="gear-reference__accent-fill" d="M17 4l4.4-2.4v4.8zM41 4l-4.4-2.4v4.8z" />
        </OpParamRefFrame>
      )

    // Plasma pictures are top views of the sheet. The part or hole edge is the
    // outline, the torch path is the accent: the kerf sits on the scrap side.
    case 'plasmaSide': {
      if (variant === 'inside') {
        // A hole: the sheet around it is the part, so the path runs inside.
        return (
          <OpParamRefFrame label={label}>
            <path className="gear-reference__guide" d="M5 4h48v26H5z" />
            <rect className="gear-reference__outline" x="15" y="9" width="28" height="16" rx="2" />
            <rect className="gear-reference__accent" x="18.5" y="12.5" width="21" height="9" rx="1" />
          </OpParamRefFrame>
        )
      }
      if (variant === 'outside') {
        return (
          <OpParamRefFrame label={label}>
            <rect className="gear-reference__outline" x="15" y="9" width="28" height="16" rx="2" />
            <rect className="gear-reference__accent" x="11.5" y="5.5" width="35" height="23" rx="4" />
          </OpParamRefFrame>
        )
      }
      // Automatic: outside the part's outline and inside its hole at once.
      return (
        <OpParamRefFrame label={label}>
          <rect className="gear-reference__outline" x="10" y="7" width="38" height="20" rx="2" />
          <rect className="gear-reference__accent" x="6.5" y="3.5" width="45" height="27" rx="4" />
          <rect className="gear-reference__outline" x="22" y="12" width="14" height="10" rx="1.5" />
          <rect className="gear-reference__accent" x="25.5" y="15.5" width="7" height="3" rx="0.5" />
        </OpParamRefFrame>
      )
    }

    case 'plasmaReverse': {
      // Standard consumables cut an outline clockwise (viewed from above);
      // reversing runs it the other way. One arrowhead per long side.
      const reversed = variant === 'on'
      return (
        <OpParamRefFrame label={label}>
          <rect className="gear-reference__outline" x="15" y="10" width="28" height="14" rx="2" />
          <rect className="gear-reference__accent" x="11" y="6" width="36" height="22" rx="4" />
          <path
            className="gear-reference__accent-fill"
            data-arrow={reversed ? 'ccw' : 'cw'}
            d={reversed ? 'M26 6l4.5-2.7v5.4zM32 28l-4.5-2.7v5.4z' : 'M32 6l-4.5-2.7v5.4zM26 28l4.5-2.7v5.4z'}
          />
        </OpParamRefFrame>
      )
    }

    case 'plasmaLeadIn': {
      // The pierce (dot) happens in the scrap, and the lead carries the torch
      // onto the cut path (guide) along the part edge.
      const edge = (
        <>
          <path className="gear-reference__outline" d="M6 34v-5.5a2.5 2.5 0 0 1 2.5-2.5h41a2.5 2.5 0 0 1 2.5 2.5V34" />
        </>
      )
      if (variant === 'arc') {
        return (
          <OpParamRefFrame label={label}>
            {edge}
            <path className="gear-reference__guide" d="M33 22h15" />
            <circle className="gear-reference__accent-fill" cx="17" cy="6" r="2.3" />
            <path className="gear-reference__accent" d="M17 6c0 9 5.5 16 13 16" />
            <path className="gear-reference__accent-fill" d="M34 22l-4.5-2.7v5.4z" />
          </OpParamRefFrame>
        )
      }
      return (
        <OpParamRefFrame label={label}>
          {edge}
          <path className="gear-reference__guide" d="M24 22h24" />
          <circle className="gear-reference__accent-fill" cx="24" cy="5" r="2.3" />
          <path className="gear-reference__accent" d="M24 7v11" />
          <path className="gear-reference__accent-fill" d="M24 22l-2.7-4.5h5.4z" />
        </OpParamRefFrame>
      )
    }

    case 'plasmaLeadInLength':
      // Measured from the pierce to the cut path. On an arc lead the same
      // value is the arc's radius, which spans the same gap.
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 34v-5.5a2.5 2.5 0 0 1 2.5-2.5h41a2.5 2.5 0 0 1 2.5 2.5V34" />
          <path className="gear-reference__guide" d="M30 22h18" />
          <circle className="gear-reference__accent-fill" cx="30" cy="5" r="2.3" />
          <path className="gear-reference__guide" d="M30 7v15" />
          <path className="gear-reference__guide" d="M14 5h13M14 22h13" />
          <path className="gear-reference__accent" d="M18 8v11" />
          <path className="gear-reference__accent-fill" d="M18 5l-2.6 3.6h5.2zM18 22l-2.6-3.6h5.2z" />
        </OpParamRefFrame>
      )

    case 'plasmaLeadOut': {
      // The torch leaves the cut path (guide) and runs off into the scrap,
      // where the arc goes out — no pierce on this end.
      const edge = (
        <>
          <path className="gear-reference__outline" d="M6 34v-5.5a2.5 2.5 0 0 1 2.5-2.5h41a2.5 2.5 0 0 1 2.5 2.5V34" />
        </>
      )
      if (variant === 'arc') {
        return (
          <OpParamRefFrame label={label}>
            {edge}
            <path className="gear-reference__guide" d="M10 22h17" />
            <path className="gear-reference__accent" d="M27 22c7.5 0 13-7 13-14" />
            <path className="gear-reference__accent-fill" d="M40 4l-2.7 4.5h5.4z" />
          </OpParamRefFrame>
        )
      }
      return (
        <OpParamRefFrame label={label}>
          {edge}
          <path className="gear-reference__guide" d="M10 22h24" />
          <path className="gear-reference__accent" d="M34 22V9" />
          <path className="gear-reference__accent-fill" d="M34 5l-2.7 4.5h5.4z" />
        </OpParamRefFrame>
      )
    }

    case 'plasmaLeadOutLength':
      return (
        <OpParamRefFrame label={label}>
          <path className="gear-reference__outline" d="M6 34v-5.5a2.5 2.5 0 0 1 2.5-2.5h41a2.5 2.5 0 0 1 2.5 2.5V34" />
          <path className="gear-reference__guide" d="M10 22h18" />
          <path className="gear-reference__guide" d="M28 22V5" />
          <path className="gear-reference__guide" d="M31 5h13M31 22h13" />
          <path className="gear-reference__accent" d="M40 8v11" />
          <path className="gear-reference__accent-fill" d="M40 5l-2.6 3.6h5.2zM40 22l-2.6-3.6h5.2z" />
        </OpParamRefFrame>
      )

    case 'plasmaStart':
      // Where on the closed contour the cut begins, and the way it sets off.
      return (
        <OpParamRefFrame label={label}>
          <rect className="gear-reference__outline" x="9" y="9" width="40" height="18" rx="3" />
          <path className="gear-reference__guide" d="M22 3v12M16 9h12" />
          <circle className="gear-reference__accent-fill" cx="22" cy="9" r="2.6" />
          <path className="gear-reference__accent" d="M27 9h8" />
          <path className="gear-reference__accent-fill" d="M39 9l-4.5-2.7v5.4z" />
        </OpParamRefFrame>
      )
  }
}
