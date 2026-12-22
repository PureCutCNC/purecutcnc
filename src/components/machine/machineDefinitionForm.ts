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

import type { MachineDefinition, PlasmaTouchOff, RotaryDefinition } from '../../engine/gcode/types'
import { resolveMachineKind, resolveOutputDialect, validateMachineDefinition } from '../../engine/gcode/types'

/**
 * Focused-form representation of a MachineDefinition. Only the fields most
 * commonly edited by hobbyists appear here; everything else stays in the
 * Advanced (raw JSON) editor.
 */
export interface MachineFormData {
  machineKind: 'router' | 'plasma'
  torchOnCommand: string
  torchOffCommand: string
  materialSelectCommand: string
  materialWaitCommand: string
  materialFeedCommand: string
  thcOnCommand: string
  thcOffCommand: string
  pierceMode: 'controller' | 'gcode'
  /** Touch-off fields as typed text; lengths in mm, feed in mm/min. */
  probeCommand: string
  probeDepth: string
  probeFeed: string
  setZeroCommand: string
  switchOffset: string
  /** `none` means the definition carries no rotary block at all. */
  rotaryAbout: 'none' | 'x' | 'y'
  rotaryDrive: 'own' | 'borrowed'
  rotaryReversed: boolean
  /** The optional Zero A program line; empty when the machine has none. */
  rotaryZeroA: string
  /** The controller converts A like a length under G20 (#1153); own axis only. */
  rotaryAngleScalesWithUnits: boolean
  name: string
  fileExtension: string
  /** Rapid speeds as typed text, mm/min; blank means the machine states none. */
  rapidSpeedXY: string
  rapidSpeedZ: string
  mmCommand: string
  inchCommand: string
  header: string
  footer: string
  operationHeader: string
  toolChangeCommands: string
  floodOnCommand: string
  mistOnCommand: string
  coolantOffCommand: string
}

/** Split a string[] into a multi-line text (one entry per line). */
export function joinLines(lines: string[]): string {
  return lines.join('\n')
}

/** Split a multi-line text into a string[] (one line per entry). */
export function splitLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
}

/** Grbl touch-off as OpenBuilds CAM writes it, with no switch offset. */
export const DEFAULT_TOUCH_OFF: PlasmaTouchOff = {
  probeCommand: 'G38.2',
  probeDepth: 30,
  probeFeed: 100,
  setZeroCommand: 'G10 L20 P0',
  switchOffset: 0,
}

/**
 * Inverse-time commands a machine gets when it first gains a rotary axis.
 * An existing block keeps whatever it carries, including an explicit `null`.
 */
export const DEFAULT_INVERSE_TIME_FEED: NonNullable<RotaryDefinition['inverseTimeFeed']> = { on: 'G93', off: 'G94' }

/** Blank or malformed text becomes NaN, which validation then rejects. */
function parseFormNumber(text: string): number {
  return text.trim() ? Number(text) : Number.NaN
}

/** Extract focused form fields from a full MachineDefinition. */
export function toFormData(def: MachineDefinition): MachineFormData {
  // Prefilled so switching a machine to G-code piercing starts from values
  // that run, not blanks; they only reach the definition in that mode.
  const touchOff = def.plasma?.touchOff ?? DEFAULT_TOUCH_OFF
  return {
    machineKind: resolveMachineKind(def),
    torchOnCommand: def.plasma?.torchOnCommand ?? '',
    torchOffCommand: def.plasma?.torchOffCommand ?? '',
    materialSelectCommand: def.plasma?.materialSelectCommand ?? '',
    materialWaitCommand: def.plasma?.materialWaitCommand ?? '',
    materialFeedCommand: def.plasma?.materialFeedCommand ?? '',
    thcOnCommand: def.plasma?.thcOnCommand ?? '',
    thcOffCommand: def.plasma?.thcOffCommand ?? '',
    pierceMode: def.plasma?.pierceMode ?? 'controller',
    probeCommand: touchOff.probeCommand,
    probeDepth: String(touchOff.probeDepth),
    probeFeed: String(touchOff.probeFeed),
    setZeroCommand: touchOff.setZeroCommand,
    switchOffset: touchOff.switchOffset === undefined ? '' : String(touchOff.switchOffset),
    rotaryAbout: def.rotary?.about ?? 'none',
    rotaryDrive: def.rotary?.drive ?? 'own',
    rotaryReversed: def.rotary?.reversed ?? false,
    rotaryZeroA: def.rotary?.zeroA ?? '',
    rotaryAngleScalesWithUnits: def.rotary?.angleScalesWithUnits === true,
    name: def.name,
    fileExtension: def.fileExtension,
    rapidSpeedXY: def.motion.rapidSpeedXY === undefined ? '' : String(def.motion.rapidSpeedXY),
    rapidSpeedZ: def.motion.rapidSpeedZ === undefined ? '' : String(def.motion.rapidSpeedZ),
    mmCommand: def.units.mmCommand ?? '',
    inchCommand: def.units.inchCommand ?? '',
    header: joinLines(def.program.header),
    footer: joinLines(def.program.footer),
    operationHeader: joinLines(def.program.operationHeader),
    toolChangeCommands: joinLines(def.toolChange.commands),
    floodOnCommand: def.coolant?.floodOnCommand ?? '',
    mistOnCommand: def.coolant?.mistOnCommand ?? '',
    coolantOffCommand: def.coolant?.coolantOffCommand ?? '',
  }
}

/**
 * Merge focused form edits onto a full MachineDefinition, leaving all
 * non-form fields untouched.
 */
export function mergeFormData(
  def: MachineDefinition,
  form: MachineFormData,
): MachineDefinition {
  const { machineKind, plasma: _plasma, rotary: _rotary, ...base } = def
  // Empty arrays and a single blank line look alike in the form; an
  // unchanged field must preserve its original representation and output.
  const mergeLines = (text: string, original: string[]) => text === joinLines(original) ? original : splitLines(text)
  // A rotary axis cannot exist on a plasma machine or a ShopBot: switching to
  // either drops the block, which validation would otherwise refuse. `None`
  // drops it too, so a definition with no rotary axis carries no key at all.
  const rotary = form.rotaryAbout !== 'none'
    && form.machineKind !== 'plasma'
    && resolveOutputDialect(def) !== 'opensbp'
    ? {
        about: form.rotaryAbout,
        drive: form.rotaryDrive,
        reversed: form.rotaryReversed,
        // The three controls never touch inverse time: whatever the block
        // carries — including an explicit null — is kept.
        inverseTimeFeed: def.rotary ? def.rotary.inverseTimeFeed : DEFAULT_INVERSE_TIME_FEED,
        // The Zero A line (#1103 slice ca-h) is a focused field: blank clears
        // it, and a definition that never had one keeps no key, so the saved
        // file does not gain a default that is not configured.
        ...(form.rotaryZeroA.trim().length > 0
          ? { zeroA: form.rotaryZeroA }
          : def.rotary?.zeroA === '' ? { zeroA: '' } : {}),
        // A copy uses the motor's own word if edited to borrow X on a Y bar.
        ...(form.rotaryAbout === 'x' && form.rotaryDrive === 'borrowed'
          && _rotary?.borrowedProgramWord !== undefined
          ? { borrowedProgramWord: _rotary.borrowedProgramWord }
          : {}),
        // Written only when ticked, and only for an own axis: a borrowed motor
        // is always millimetre-only, so the flag would say nothing (#1153).
        ...(form.rotaryAngleScalesWithUnits && form.rotaryDrive === 'own'
          ? { angleScalesWithUnits: true }
          : {}),
      }
    : null
  const { rapidSpeedXY: _rapidSpeedXY, rapidSpeedZ: _rapidSpeedZ, ...motion } = def.motion
  return {
    ...base,
    ...(rotary ? { rotary } : {}),
    // Preserve absence on legacy router definitions; no format migration.
    ...(form.machineKind === 'plasma'
      ? {
          machineKind: 'plasma',
          plasma: {
            torchOnCommand: form.torchOnCommand,
            torchOffCommand: form.torchOffCommand,
            ...(form.pierceMode === 'controller'
              ? {
                  materialSelectCommand: form.materialSelectCommand,
                  materialWaitCommand: form.materialWaitCommand,
                  materialFeedCommand: form.materialFeedCommand,
                }
              : {}),
            ...(form.thcOnCommand.trim() ? { thcOnCommand: form.thcOnCommand } : {}),
            ...(form.thcOffCommand.trim() ? { thcOffCommand: form.thcOffCommand } : {}),
            pierceMode: form.pierceMode,
            ...(form.pierceMode === 'gcode'
              ? {
                  touchOff: {
                    probeCommand: form.probeCommand,
                    probeDepth: parseFormNumber(form.probeDepth),
                    probeFeed: parseFormNumber(form.probeFeed),
                    setZeroCommand: form.setZeroCommand,
                    // Blank means no offset (0) and leaves the key absent.
                    ...(form.switchOffset.trim() ? { switchOffset: parseFormNumber(form.switchOffset) } : {}),
                  },
                }
              : {}),
          },
        }
      : machineKind ? { machineKind: 'router' } : {}),
    name: form.name,
    fileExtension: form.fileExtension,
    // Blank leaves the key absent, so an unset speed never reaches the file.
    motion: {
      ...motion,
      ...(form.rapidSpeedXY.trim() ? { rapidSpeedXY: parseFormNumber(form.rapidSpeedXY) } : {}),
      ...(form.rapidSpeedZ.trim() ? { rapidSpeedZ: parseFormNumber(form.rapidSpeedZ) } : {}),
    },
    units: {
      ...def.units,
      mmCommand: form.mmCommand || null,
      inchCommand: form.inchCommand || null,
    },
    program: {
      ...def.program,
      header: mergeLines(form.header, def.program.header),
      footer: mergeLines(form.footer, def.program.footer),
      operationHeader: mergeLines(form.operationHeader, def.program.operationHeader),
    },
    toolChange: {
      ...def.toolChange,
      commands: mergeLines(form.toolChangeCommands, def.toolChange.commands),
    },
    coolant:
      def.coolant || form.floodOnCommand || form.mistOnCommand || form.coolantOffCommand
        ? {
            ...def.coolant,
            floodOnCommand: form.floodOnCommand,
            mistOnCommand: form.mistOnCommand,
            coolantOffCommand: form.coolantOffCommand,
          }
        : null,
  }
}

/**
 * Validate a MachineDefinition through Zod, returning the parsed definition
 * or a user-friendly error message. Returns `{ok: definition}` or
 * `{error: "..."}` — never throws.
 */
export function validateDef(
  data: unknown,
): { ok: MachineDefinition; error?: undefined } | { ok?: undefined; error: string } {
  try {
    const def = validateMachineDefinition(data)
    return { ok: def }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : String(err)
    return { error: formatZodMessage(message) }
  }
}

/**
 * Try to make a Zod error message more user-friendly by unwrapping nested
 * issue arrays and stripping internal paths.
 */
function formatZodMessage(message: string): string {
  // Zod messages typically contain JSON-encoded issue arrays. Extract the
  // first useful sentence or return the raw message.
  const trimmed = message.trim()

  // Detect a JSON-encoded issues array. Greedy: an issue's own `path` or
  // `values` array closes with `]` long before the outer array does.
  const issuesMatch = trimmed.match(/^\[[\s\S]*\]/)
  if (!issuesMatch) {
    return trimmed
  }

  try {
    const issues: Array<{ message?: string; path?: Array<string | number> }> =
      JSON.parse(issuesMatch[0])
    if (!Array.isArray(issues) || issues.length === 0) {
      return trimmed
    }

    const first = issues[0]
    const path = first.path?.join('.') ?? ''
    const msg = first.message ?? 'Unknown validation error'
    return path ? `${msg} (at ${path})` : msg
  } catch {
    return trimmed
  }
}
