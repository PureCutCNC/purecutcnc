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

/**
 * Rapid traverse speeds and the time a rapid takes (issue #642).
 *
 * Estimates only. Exported programs never read these speeds: G0 carries no
 * feed word, and the controller decides how fast a rapid really runs.
 */

import type { ProjectMeta } from '../../types/project'
import { convertLength } from '../../utils/units'
import type { Units } from '../../utils/units'
import type { ToolpathPoint } from '../toolpaths/types'
import type { MachineDefinition } from './types'

/**
 * Used for a speed the machine does not state, in mm/min. Deliberately low: on
 * an unknown machine a lift should look slow rather than fast, so that a link
 * chosen by time (#1485) favours staying down.
 */
export const DEFAULT_RAPID_SPEED_XY = 3000
export const DEFAULT_RAPID_SPEED_Z = 1000

/** Rapid speeds in project units per minute. */
export interface RapidSpeeds {
  xy: number
  z: number
}

type RapidSpeedSource = { motion: Pick<MachineDefinition['motion'], 'rapidSpeedXY' | 'rapidSpeedZ'> }

/** The machine's rapid speeds in `units` per minute, with defaults for missing ones. */
export function resolveRapidSpeeds(definition: RapidSpeedSource | null | undefined, units: Units): RapidSpeeds {
  return {
    xy: convertLength(definition?.motion.rapidSpeedXY ?? DEFAULT_RAPID_SPEED_XY, 'mm', units),
    z: convertLength(definition?.motion.rapidSpeedZ ?? DEFAULT_RAPID_SPEED_Z, 'mm', units),
  }
}

/** Rapid speeds of the project's selected machine. */
export function projectRapidSpeeds(meta: Pick<ProjectMeta, 'units' | 'machineDefinitions' | 'selectedMachineId'>): RapidSpeeds {
  return resolveRapidSpeeds(meta.machineDefinitions.find(({ id }) => id === meta.selectedMachineId), meta.units)
}

/** True when the machine states both speeds, so an estimate needs no default. */
export function statesRapidSpeeds(definition: RapidSpeedSource | null | undefined): boolean {
  return definition?.motion.rapidSpeedXY !== undefined && definition.motion.rapidSpeedZ !== undefined
}

/**
 * Seconds a rapid takes: as long as its slowest axis, because X, Y and Z move
 * together. Acceleration is ignored, so short rapids come out slightly fast.
 * A turn of the bar is not counted; the machine states no speed for it.
 */
export function rapidMoveSeconds(from: ToolpathPoint, to: ToolpathPoint, speeds: RapidSpeeds): number {
  const xy = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y))
  return Math.max(xy / speeds.xy, Math.abs(to.z - from.z) / speeds.z) * 60
}
