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

import { invalidToolCutterProfileField } from './taperedBallGeometry'
import { TOOL_TYPES } from './types/project'
import { normalizePlasmaTool, plasmaToolDefaults } from './toolPolicy'
import { isToolNumber } from './toolNumbers'
import { invalidToolPresetField } from './toolPresets'
import type { Tool, ToolPreset, ToolType } from './types/project'

export interface ToolLibraryEntry extends Omit<Tool, 'id'> {
  key: string
}

export interface ToolLibraryFile {
  name: string
  version: string
  tools: ToolLibraryEntry[]
}

const TOOL_LIBRARY_VERSION = '1'
const TOOL_MATERIALS: Tool['material'][] = ['carbide', 'hss']
const TOOL_UNITS: Tool['units'][] = ['mm', 'inch']

let bundledToolLibraryPromise: Promise<ToolLibraryFile> | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback
}

function parseToolLibraryEntry(value: unknown, index: number): ToolLibraryEntry | null {
  if (!isRecord(value)) {
    return null
  }

  const key = readString(value.key, `tool_${index + 1}`)
  const name = readString(value.name, `Library Tool ${index + 1}`)
  const units = TOOL_UNITS.includes(value.units as Tool['units']) ? (value.units as Tool['units']) : null
  const type = TOOL_TYPES.includes(value.type as ToolType) ? (value.type as ToolType) : null
  if (invalidToolPresetField(value.presets, type) || invalidToolCutterProfileField(value)) return null
  if (units && type === 'plasma') {
    try {
      const tool = normalizePlasmaTool({ ...plasmaToolDefaults(units), ...value, id: key, name, units, type } as Tool)
      const { id: _id, ...entry } = tool
      return { ...entry, key }
    } catch {
      return null
    }
  }
  const material = TOOL_MATERIALS.includes(value.material as Tool['material'])
    ? (value.material as Tool['material'])
    : null

  if (!units || !type || !material) {
    return null
  }

  const diameter = isFiniteNumber(value.diameter) && value.diameter > 0 ? value.diameter : null
  const vBitAngle = isFiniteNumber(value.vBitAngle) && value.vBitAngle > 0 && value.vBitAngle < 180
    ? value.vBitAngle
    : null
  const flutes = isFiniteNumber(value.flutes) && value.flutes >= 1 ? Math.round(value.flutes) : null
  const defaultRpm = isFiniteNumber(value.defaultRpm) && value.defaultRpm > 0 ? Math.round(value.defaultRpm) : null
  const defaultFeed = isFiniteNumber(value.defaultFeed) && value.defaultFeed > 0 ? value.defaultFeed : null
  const defaultPlungeFeed =
    isFiniteNumber(value.defaultPlungeFeed) && value.defaultPlungeFeed > 0 ? value.defaultPlungeFeed : null
  const defaultStepdown =
    isFiniteNumber(value.defaultStepdown) && value.defaultStepdown > 0 ? value.defaultStepdown : null
  const defaultStepover =
    isFiniteNumber(value.defaultStepover) && value.defaultStepover > 0 && value.defaultStepover <= 1
      ? value.defaultStepover
      : null
  const maxCutDepth =
    isFiniteNumber(value.maxCutDepth) && value.maxCutDepth >= 0 ? value.maxCutDepth : 0

  if (
    diameter === null
    || flutes === null
    || defaultRpm === null
    || defaultFeed === null
    || defaultPlungeFeed === null
    || defaultStepdown === null
    || defaultStepover === null
  ) {
    return null
  }

  return {
    key,
    name,
    units,
    type,
    diameter,
    vBitAngle: type === 'v_bit' ? (vBitAngle ?? 60) : null,
    ...(type === 'bowl_tray' ? { cornerRadius: Number(value.cornerRadius) } : {}),
    ...(type === 'tapered_ball_endmill' ? {
      tipRadius: Number(value.tipRadius),
      taperAngle: Number(value.taperAngle),
    } : {}),
    ...(type === 'bowl_tray' || type === 'point_roundover' || type === 'tapered_ball_endmill'
      ? { cuttingLength: Number(value.cuttingLength) }
      : {}),
    flutes,
    material,
    defaultRpm,
    defaultFeed,
    defaultPlungeFeed,
    defaultStepdown,
    defaultStepover,
    maxCutDepth,
    ...(isToolNumber(value.number) ? { number: value.number } : {}),
    ...(Array.isArray(value.presets) ? { presets: value.presets as ToolPreset[] } : {}),
  }
}

/**
 * Parse a tool-library payload, dropping any entry that fails validation.
 *
 * Exported for the structural test over `public/tool-library.json`: the drop is
 * silent by design at runtime (one bad entry must not take the whole library
 * down), which is exactly why a test has to assert that no bundled entry is
 * being dropped. `loadBundledToolLibrary` needs `fetch`, so it cannot serve.
 */
export function parseToolLibraryFile(value: unknown): ToolLibraryFile {
  if (!isRecord(value) || !Array.isArray(value.tools)) {
    throw new Error('Tool library JSON is missing a valid tools array.')
  }

  const tools = value.tools
    .map((entry, index) => parseToolLibraryEntry(entry, index))
    .filter((entry): entry is ToolLibraryEntry => entry !== null)

  return {
    name: readString(value.name, 'Bundled tool library'),
    version: readString(value.version, TOOL_LIBRARY_VERSION),
    tools,
  }
}

export class ToolLibraryFileError extends Error {
  readonly reason: 'json' | 'format' | 'version' | 'row' | 'field' | 'duplicateKey'
  readonly row: number
  readonly field: string

  constructor(reason: ToolLibraryFileError['reason'], row = 0, field = '') {
    super(`Invalid tool library: ${reason}${row ? ` at row ${row}` : ''}${field ? ` (${field})` : ''}.`)
    this.reason = reason
    this.row = row
    this.field = field
  }
}

/** Copy only native library fields. Project IDs and picker state stay out of the file. */
function toolLibraryEntry(tool: Omit<Tool, 'id'>, key: string): ToolLibraryEntry {
  const {
    name, units, type, diameter, vBitAngle, flutes, material, defaultRpm, defaultFeed,
    defaultPlungeFeed, defaultStepdown, defaultStepover, maxCutDepth,
    pierceHeight, cutHeight, pierceDelay, qtplasmacMaterialNumber, number, presets,
    cornerRadius, tipRadius, taperAngle, cuttingLength,
  } = tool
  return {
    key, name, units, type, diameter, vBitAngle, flutes, material, defaultRpm, defaultFeed,
    defaultPlungeFeed, defaultStepdown, defaultStepover, maxCutDepth,
    ...(type === 'bowl_tray' ? { cornerRadius } : {}),
    ...(type === 'tapered_ball_endmill' ? { tipRadius, taperAngle } : {}),
    ...(type === 'bowl_tray' || type === 'point_roundover' || type === 'tapered_ball_endmill' ? { cuttingLength } : {}),
    ...(type === 'plasma' ? {
      pierceHeight: pierceHeight ?? 0,
      cutHeight: cutHeight ?? 0,
      pierceDelay: pierceDelay ?? 0,
      ...(qtplasmacMaterialNumber === undefined ? {} : { qtplasmacMaterialNumber }),
    } : number === undefined ? {} : { number }),
    ...(presets === undefined ? {} : { presets }),
  }
}

function validateCustomToolLibrary(value: unknown): ToolLibraryFile {
  if (!isRecord(value) || !Array.isArray(value.tools)
    || typeof value.name !== 'string' || !value.name.trim()
    || Object.keys(value).some((key) => key !== 'tools' && key !== 'name' && key !== 'version')) {
    throw new ToolLibraryFileError('format')
  }
  if (value.version !== TOOL_LIBRARY_VERSION) throw new ToolLibraryFileError('version')

  const keys = new Set<string>()
  const tools = value.tools.map((source: unknown, index: number) => {
    const row = index + 1
    if (!isRecord(source)) throw new ToolLibraryFileError('row', row)

    if (!readString(source.key, '')) throw new ToolLibraryFileError('field', row, 'key')
    if (typeof source.name !== 'string') throw new ToolLibraryFileError('field', row, 'name')
    for (const field of ['diameter', 'defaultFeed'] as const) {
      if (!isFiniteNumber(source[field])) throw new ToolLibraryFileError('field', row, field)
    }
    if (source.type === 'v_bit' && !isFiniteNumber(source.vBitAngle)) {
      throw new ToolLibraryFileError('field', row, 'vBitAngle')
    }
    if (source.number !== undefined && (source.type === 'plasma' || !isToolNumber(source.number))) {
      throw new ToolLibraryFileError('field', row, 'number')
    }
    const invalidProfile = invalidToolCutterProfileField(source)
    if (invalidProfile) throw new ToolLibraryFileError('field', row, invalidProfile)
    const invalidPreset = invalidToolPresetField(source.presets, source.type)
    if (invalidPreset) throw new ToolLibraryFileError('field', row, invalidPreset)
    if (source.type === 'plasma') {
      for (const field of ['pierceHeight', 'cutHeight', 'pierceDelay'] as const) {
        const setting = source[field]
        if (!isFiniteNumber(setting) || setting < 0) throw new ToolLibraryFileError('field', row, field)
      }
    }
    const parsed = parseToolLibraryEntry(source, index)
    if (!parsed) throw new ToolLibraryFileError('row', row)

    // Project tools may have blank names. Preserve the name as entered.
    const entry = toolLibraryEntry({ ...parsed, name: source.name }, parsed.key)
    // The bundled parser supplies legacy defaults and can ignore invalid or
    // unfamiliar values. A shop file must never silently lose a supplied setting.
    for (const [field, setting] of Object.entries(source)) {
      if (!Object.hasOwn(entry, field) || entry[field as keyof ToolLibraryEntry] !== setting) {
        throw new ToolLibraryFileError('field', row, field)
      }
    }
    if (entry.type === 'plasma') {
      for (const field of ['defaultPlungeFeed', 'defaultRpm', 'flutes', 'defaultStepdown', 'defaultStepover', 'maxCutDepth'] as const) {
        if (!isFiniteNumber(entry[field]) || entry[field] < 0) {
          throw new ToolLibraryFileError('field', row, field)
        }
      }
      if (!TOOL_MATERIALS.includes(entry.material)) {
        throw new ToolLibraryFileError('field', row, 'material')
      }
      if (entry.vBitAngle !== null
        && (!isFiniteNumber(entry.vBitAngle) || entry.vBitAngle <= 0 || entry.vBitAngle >= 180)) {
        throw new ToolLibraryFileError('field', row, 'vBitAngle')
      }
    }
    if (keys.has(entry.key)) throw new ToolLibraryFileError('duplicateKey', row)
    keys.add(entry.key)
    return entry
  })
  return { name: value.name, version: TOOL_LIBRARY_VERSION, tools }
}

export function readCustomToolLibrary(content: string): ToolLibraryFile {
  let payload: unknown
  try {
    payload = JSON.parse(content)
  } catch {
    throw new ToolLibraryFileError('json')
  }
  return validateCustomToolLibrary(payload)
}

export function serializeProjectToolLibrary(name: string, tools: readonly Tool[]): string {
  const library = validateCustomToolLibrary({
    name,
    version: TOOL_LIBRARY_VERSION,
    tools: tools.map((tool, index) => toolLibraryEntry(tool, `tool_${index + 1}`)),
  })
  return `${JSON.stringify(library, null, 2)}\n`
}

export async function loadBundledToolLibrary(): Promise<ToolLibraryFile> {
  if (!bundledToolLibraryPromise) {
    bundledToolLibraryPromise = fetch(`${import.meta.env.BASE_URL}tool-library.json`)
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Failed to load tool library (${response.status}).`)
        }

        const payload = await response.json()
        return parseToolLibraryFile(payload)
      })
      .catch((error) => {
        bundledToolLibraryPromise = null
        throw error instanceof Error ? error : new Error('Failed to load tool library.')
      })
  }

  return bundledToolLibraryPromise
}
