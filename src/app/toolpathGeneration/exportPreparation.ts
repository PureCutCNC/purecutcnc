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
 * Assembling a G-code export from asynchronous generation (issue #675).
 *
 * Framework-free on purpose: these are the rules that decide whether a program
 * may be written to a file, and they are worth testing without a renderer in
 * the way.
 *
 * ## The rule
 *
 * **A program is all of its operations or it is nothing.** The synchronous
 * implementation this replaces mapped over the selected operations and dropped
 * any that came back empty — which, the moment generation could fail or be
 * cancelled, would quietly write a file missing a pass. A part machined from
 * that program is wrong in a way the operator cannot see until the cut. So a
 * member that failed, was cancelled, was superseded, or has no tool blocks the
 * whole export and says which one; nothing is ever filtered out to make the
 * remainder postable.
 *
 * ## One program per setup
 *
 * The operator turns the part by hand between machining setups, so an export
 * of a project with more than one setup is a *set* of programs, one per setup
 * (issue #946). The rule above scales with it: the export is all of its
 * programs or it is nothing — an error in one program blocks every file.
 *
 * ## The token
 *
 * A prepared program is bound to the inputs it was built from. Generation is
 * asynchronous and the save dialog is asynchronous, so between "preview looks
 * right" and "bytes hit the disk" the project, machine, selection or options
 * can all change. The token is what makes that detectable rather than
 * plausible: it is revalidated against the live context before the dialog
 * opens, and the bytes are frozen once it does.
 */

import { runPostProcessor } from '../../engine/gcode/postprocessor'
import { planSetupPrograms } from '../../engine/gcode/setupPrograms'
import { layerSupportWarnings } from '../../engine/simulation/layerSupport'
import { machineExportDiagnostics } from '../../engine/gcode/types'
import type { MachineDefinition, PostProcessorResult } from '../../engine/gcode/types'
import type { MachineTemplateDiagnostic } from '../../engine/gcode/templateRules'
import { normalizeToolForProject, type NormalizedTool } from '../../engine/toolpaths'
import type { ToolpathResult } from '../../engine/toolpaths'
import { warningSeverity, type ToolpathWarning } from '../../engine/toolpaths/warningCodes'
import { projectMachineMismatch, operationHiddenByProjectType } from '../../store/helpers/projectType'
import type { Operation, Project, SetupFace } from '../../types/project'
import type { GenerationContext, ToolpathGenerationService } from './service'

export interface ExportPostOptions {
  emitToolChanges: boolean
  emitCoolant: boolean
  programName: string
  captureMotionTrace: boolean
}

/** One operation, its normalized tool, and its generated path — the postprocessor's input row. */
export interface PreparedOperation {
  operation: Operation
  tool: NormalizedTool
  toolpath: ToolpathResult
}

/** One program of an export: the operations of one setup, posted. */
export interface PreparedProgram {
  /** The setup the program is for; null for a project without setups. */
  setupId: string | null
  /** The setup's name, for labelling the program; null with `setupId`. */
  setupName: string | null
  /** 1-based program number: the setup's position in the project. */
  programNumber: number
  face: SetupFace
  /** Suggested file name, without the extension. */
  fileStem: string
  result: PostProcessorResult
  /** This program's operations, in the order they are cut. */
  operations: PreparedOperation[]
}

/**
 * The inputs a prepared program was built from. Comparing this against the live
 * context is how a preview is proven still exportable.
 */
export interface ExportPreparationToken {
  /** Monotonic per dialog; distinguishes two preparations with identical inputs. */
  id: number
  documentKey: number
  /** Reference identity, not a copy: an edit produces a new project object. */
  project: Project
  operationIds: readonly string[]
  definitionId: string
  optionsKey: string
}

export type ExportBlockReason =
  | { kind: 'no-machine' }
  /** The selected machine's templates still break a #1057 rule (#1119). The
   *  list is what the export dialog shows; no program is generated at all. */
  | { kind: 'machine-invalid'; diagnostics: MachineTemplateDiagnostic[] }
  | { kind: 'no-operations' }
  | { kind: 'generation-failed'; operationId: string; message: string }
  | { kind: 'generation-cancelled'; operationId: string }
  | { kind: 'generation-superseded'; operationId: string }
  | { kind: 'missing-tool'; operationId: string }
  | { kind: 'stale' }

export type ExportPreparation =
  | { status: 'preparing'; token: ExportPreparationToken }
  /** One program per setup that has a selected operation, in setup order; never empty. */
  | { status: 'ready'; token: ExportPreparationToken; programs: PreparedProgram[] }
  | { status: 'blocked'; token: ExportPreparationToken; reason: ExportBlockReason }

/**
 * Does this program carry a code that makes it unsafe to save?
 *
 * The export dialog and the save path share this one predicate so the button
 * and the bytes cannot disagree: a warning annotates a program the operator can
 * still cut, an error is a program that would machine the wrong thing. The
 * severity of a code is the engine's call (`warningSeverity`), not the
 * dialog's — this only asks whether any of them is an error (issue #755).
 */
export function programHasError(warnings: readonly ToolpathWarning[]): boolean {
  return warnings.some((warning) => warningSeverity(warning.code) === 'error')
}

/** An export is every one of its programs: an error in any of them blocks them all. */
export function exportHasError(programs: readonly PreparedProgram[]): boolean {
  return programs.some((program) => programHasError(program.result.warnings))
}

/** Stable key for the postprocessor options, so an option change invalidates a token. */
export function exportOptionsKey(options: ExportPostOptions): string {
  return [
    options.emitToolChanges ? '1' : '0',
    options.emitCoolant ? '1' : '0',
    options.captureMotionTrace ? '1' : '0',
    options.programName,
  ].join('|')
}

export function createExportToken(
  id: number,
  context: GenerationContext,
  operationIds: readonly string[],
  definition: MachineDefinition,
  options: ExportPostOptions,
): ExportPreparationToken {
  return {
    id,
    documentKey: context.documentKey,
    project: context.project,
    operationIds: [...operationIds],
    definitionId: definition.id,
    optionsKey: exportOptionsKey(options),
  }
}

/**
 * Does this token still describe the live inputs?
 *
 * Project identity is compared by reference: any edit produces a new object, so
 * this is both cheap and strict. Strict is the right direction — re-preparing
 * an export that did not really change costs a moment; writing a file from
 * inputs that did costs a part.
 */
export function tokenMatchesContext(
  token: ExportPreparationToken,
  context: GenerationContext,
  operationIds: readonly string[],
  definition: MachineDefinition | null,
  options: ExportPostOptions,
): boolean {
  if (!definition) return false
  if (token.documentKey !== context.documentKey) return false
  if (token.project !== context.project) return false
  if (token.definitionId !== definition.id) return false
  if (token.optionsKey !== exportOptionsKey(options)) return false
  if (token.operationIds.length !== operationIds.length) return false
  return token.operationIds.every((id, index) => id === operationIds[index])
}

/**
 * Await every selected operation, then post the complete set.
 *
 * `signal` abandons the preparation; the service settles each consumer, and the
 * caller discards whatever comes back here.
 */
export async function prepareExport(
  service: ToolpathGenerationService,
  context: GenerationContext,
  token: ExportPreparationToken,
  definition: MachineDefinition | null,
  options: ExportPostOptions,
  signal?: AbortSignal,
): Promise<ExportPreparation> {
  if (!definition) {
    return { status: 'blocked', token, reason: { kind: 'no-machine' } }
  }

  // A machine that still breaks a template rule is refused before any toolpath
  // is requested (#1119). Deciding it here means the dialog names the exact
  // lines and no generation work is spent on a program that cannot be written;
  // `runPostProcessor` and the save path re-check the same pure list, so this
  // cannot be bypassed by a stale preview or a direct call.
  const machineDiagnostics = machineExportDiagnostics(definition)
  if (machineDiagnostics.length > 0) {
    return { status: 'blocked', token, reason: { kind: 'machine-invalid', diagnostics: machineDiagnostics } }
  }

  // Only an operation in an Around setup of a non-rotary project is left out:
  // that setup's face does not exist for the type (issue #1028, rule (a)), so
  // it is not requested, not posted, and in no program's operation list. An
  // operation of the other family stays in, so the postprocessor skips it and
  // the dialog shows its warning (issue #960). `planSetupPrograms` sees the
  // same filtered set, so the "every prepared operation is in a program" check
  // still balances. An id that names no operation is left in, so the existing
  // missing-operation block still reports it.
  const cutOperationIds = token.operationIds.filter((operationId) => {
    const operation = token.project.operations.find((candidate) => candidate.id === operationId)
    return operation === undefined || !operationHiddenByProjectType(token.project, operation)
  })

  if (cutOperationIds.length === 0) {
    return { status: 'blocked', token, reason: { kind: 'no-operations' } }
  }

  // A single-program download still starts from the earlier operations
  // planned on that blank. Request those paths for workholding only, never
  // add them to the user's file selection or mix in another layer's cuts.
  const requested = new Set(cutOperationIds)
  const supportLayers = new Map<string, number>()
  const unverified = new Set<number>()
  const supportBlanks = token.project.bands?.layers ?? (token.project.stock.shaped && token.project.stock.sourceFeature ? [token.project.stock.sourceFeature] : [])
  supportBlanks.forEach((_, index) => {
    const ordered = token.project.setups.filter(s => (s.band ?? 0) === index)
      .flatMap(s => token.project.operations.filter(o => o.setupId === s.id))
    let end = ordered.length
    while (end && !requested.has(ordered[end - 1].id)) end--
    for (const op of ordered.slice(0, end)) {
      if (!op.enabled || requested.has(op.id)) continue
      if (!op.toolRef || !token.project.tools.some(tool => tool.id === op.toolRef)) unverified.add(index)
      else supportLayers.set(op.id, index)
    }
  })

  // Requested together rather than in sequence: they are independent, and the
  // service's own queue decides the order work actually runs in. The assembled
  // rows below are put back into project order regardless, because the order
  // operations are posted in is the order they will be cut.
  const outcomes = await Promise.all(
    [...cutOperationIds, ...supportLayers.keys()].map(async (operationId) => ({
      operationId,
      outcome: await service.request(context, operationId, { purpose: 'export', signal }),
    })),
  )

  const sequence: PreparedOperation[] = []
  for (const { operationId, outcome } of outcomes) {
    // A missing support path makes the whole blank's support prediction
    // incomplete. Never replay the remaining cuts as if that pass did nothing.
    const layer = supportLayers.get(operationId)
    if (layer !== undefined && (outcome.status === 'failed' ||
      (outcome.status === 'completed' && outcome.result.warnings.some(w => warningSeverity(w.code) === 'error')))) {
      unverified.add(layer)
      continue
    }
    if (outcome.status === 'failed') {
      return {
        status: 'blocked',
        token,
        reason: { kind: 'generation-failed', operationId, message: outcome.failure.message },
      }
    }
    if (outcome.status === 'cancelled') {
      return { status: 'blocked', token, reason: { kind: 'generation-cancelled', operationId } }
    }
    if (outcome.status === 'superseded') {
      return { status: 'blocked', token, reason: { kind: 'generation-superseded', operationId } }
    }

    const operation = token.project.operations.find((candidate) => candidate.id === operationId)
    const toolRecord = operation?.toolRef
      ? token.project.tools.find((tool) => tool.id === operation.toolRef) ?? null
      : null
    if (!operation || !toolRecord) {
      return { status: 'blocked', token, reason: { kind: 'missing-tool', operationId } }
    }

    sequence.push({
      operation,
      tool: normalizeToolForProject(toolRecord, token.project),
      toolpath: outcome.result,
    })
  }

  const prepared = sequence.filter(row => requested.has(row.operation.id))

  // A project whose type and machine disagree cannot be exported (issue
  // #1028). Every program of it carries the refusal as an **error** warning, so
  // the dialog names the machine and disables Save through the same
  // `exportHasError` path any other refusing code takes — the postprocessor
  // and the emitters stay untouched. The two mismatch reasons get their own
  // code: a router on a rotary project is the right family of machine missing
  // its rotary axis, and saying so is the difference between a message the
  // operator can act on and one that reads as "wrong machine" (issue #1112,
  // item 35).
  const mismatch = projectMachineMismatch(token.project)
  const mismatchWarning: ToolpathWarning | null = mismatch === null
    ? null
    : mismatch.reason === 'missing-rotary'
      ? { code: 'exportMachineMissingRotaryAxis', params: { machine: mismatch.machineName } }
      : { code: 'exportMachineTypeMismatch', params: { machine: mismatch.machineName, expected: mismatch.expected } }

  // One program per setup. The postprocessor sees the captured project, not
  // the live one: origin, units, names, tools and setups have to come from the
  // same revision as the paths.
  const preparedById = new Map(prepared.map((row) => [row.operation.id, row]))
  const programs: PreparedProgram[] = planSetupPrograms(token.project, cutOperationIds).map((program) => {
    const operations = program.operationIds.flatMap((operationId) => {
      const row = preparedById.get(operationId)
      return row ? [row] : []
    })
    const result = runPostProcessor({
      project: token.project,
      operations,
      definition,
      options: {
        emitToolChanges: options.emitToolChanges,
        emitCoolant: options.emitCoolant,
        programName: options.programName,
        captureMotionTrace: options.captureMotionTrace,
      },
    })
    return {
      setupId: program.setup?.id ?? null,
      setupName: program.setup?.name ?? null,
      programNumber: program.programNumber,
      face: program.face,
      fileStem: program.fileStem,
      operations,
      result: mismatchWarning
        ? { ...result, warnings: [...result.warnings, mismatchWarning] }
        : result,
    }
  })

  supportBlanks.forEach((layer, index) => {
    const last = programs.filter(p => token.project.setups.some(s => s.id === p.setupId && (s.band ?? 0) === index)).at(-1)
    if (!last) return
    if (unverified.has(index)) {
      last.result.warnings.push({ code: 'layerSupportIncomplete', params: { layer: layer.name } })
      return
    }
    for (const { operationId, warning } of layerSupportWarnings(token.project, index, sequence)) {
      const program = programs.find(p => p.operations.some(row => row.operation.id === operationId)) ?? last
      program.result.warnings.push(warning)
    }
  })

  // Every prepared operation is in exactly one program. One that fell between
  // them would be a pass missing from every file.
  const posted = programs.reduce((count, program) => count + program.operations.length, 0)
  if (posted !== prepared.length) {
    return { status: 'blocked', token, reason: { kind: 'stale' } }
  }

  return { status: 'ready', token, programs }
}
