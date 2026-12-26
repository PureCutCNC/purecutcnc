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

/** Which letters the V-carve lettering test carves (issue #1565). */

import { getTextFontOptions } from '../text'
import type { TextFontId } from '../types/project'
import { LETTERING_OPERATIONS, roundEndedE, type LetteringCase, type LetteringOutcome, type LetteringProblem, type LetteringSource } from './vcarveLettering'
import knownFailures from './vcarveLetteringKnown.json' with { type: 'json' }

const CHARACTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,:;!?&@#$%()/-+=\'"']
/** One each of: holes, long parallel strokes, curves, two outlines, diagonals. */
const SAMPLE = [...'BERSi8&']

const outlineFonts = getTextFontOptions('outline')
const baseFonts = outlineFonts.filter(({ slant, widthScale }) => !slant && !widthScale).map(({ id }) => id)
const derivedFonts: TextFontId[] = ['helvetiker_bold_italic', 'helvetiker_bold_condensed', 'droid_serif_bold_italic']

const letters = (fontIds: readonly TextFontId[], characters: readonly string[], source: LetteringSource, bitAngle: number): LetteringCase[] => (
  LETTERING_OPERATIONS.flatMap((operation) => fontIds.flatMap((fontId) => characters.map((char) => ({
    operation, source, glyph: { char, fontId }, bitAngle,
  }))))
)

/**
 * The letters every PR carves. Keep the whole file under 20 seconds on the Linux
 * CI runner; new letters belong in the nightly set (#1565).
 */
export function smallLetteringCases(): LetteringCase[] {
  const letter = (operation: LetteringCase['operation'], source: LetteringSource, char: string): LetteringCase => (
    { operation, source, glyph: { char, fontId: 'helvetiker_bold' }, bitAngle: 90 }
  )
  const roundE = (operation: LetteringCase['operation']): LetteringCase => (
    { operation, source: 'dxf', glyph: roundEndedE(), bitAngle: 90 }
  )
  return [
    // Holes of a raised letter that arrive as separate shapes (#1537).
    letter('flatRaised', 'text', 'B'), letter('flatRaised', 'expanded', 'B'), letter('flatRaised', 'dxf', 'B'),
    letter('flatPocketed', 'text', 'B'), letter('flatPocketed', 'dxf', 'S'),
    // Long strokes with rounded ends (#1563).
    roundE('medial'), roundE('offset'), roundE('flatPocketed'),
    letter('medial', 'text', 'O'), letter('medial', 'expanded', 'S'), letter('medial', 'dxf', 'i'),
    letter('offset', 'text', 'E'), letter('offset', 'expanded', 'i'),
  ]
}

/** Every character in every base font, then samples of the other fonts, sources and bit. */
export function fullLetteringCases(): LetteringCase[] {
  const outlines = [6, 6.4].flatMap((stroke) => [28, 30, 31].map((arm) => roundEndedE(stroke, arm)))
  return [
    ...letters(baseFonts, CHARACTERS, 'text', 90),
    ...letters(derivedFonts, SAMPLE, 'text', 90),
    ...letters(baseFonts, SAMPLE, 'text', 60),
    ...letters(['helvetiker_bold', 'droid_serif_regular'], SAMPLE, 'expanded', 90),
    ...letters(['helvetiker_bold', 'droid_serif_regular'], SAMPLE, 'dxf', 90),
    ...LETTERING_OPERATIONS.flatMap((operation) => outlines.map((glyph): LetteringCase => ({
      operation, source: 'dxf', glyph, bitAngle: 90,
    }))),
  ]
}

/** Wrong areas up to this size are corners and grid noise, in mm². */
const AREA_LIMIT = 1

/**
 * A failure with an open issue. Only its own kind of problem is excused, up to
 * the area recorded for each case, so a listed letter that loses a stroke still
 * fails.
 */
interface KnownFailure {
  issue: number
  kind: LetteringProblem['kind']
  cases: Record<string, number>
}

export interface LetteringVerdict {
  /** `known`: wrong only in ways an open issue covers. */
  status: 'correct' | 'known' | 'wrong'
  messages: string[]
}

/**
 * Judge one letter. A listed case that now comes out right is `wrong` too: the
 * list has to shrink with the fix, or it would hide the next regression.
 */
export function letteringVerdict(
  { name, problems }: LetteringOutcome, known: readonly KnownFailure[] = knownFailures as unknown as KnownFailure[],
): LetteringVerdict {
  const messages: string[] = []
  let excused = false
  for (const { kind, area, text } of problems) {
    const entry = known.find((candidate) => candidate.kind === kind && name in candidate.cases)
    const limit = entry ? entry.cases[name] + AREA_LIMIT : AREA_LIMIT
    if (kind !== 'empty' && area <= limit) continue
    messages.push(text)
  }
  for (const { issue, kind, cases } of known) {
    if (!(name in cases)) continue
    excused = true
    // Half the limit, so a letter near it does not flip between platforms.
    const area = problems.find((problem) => problem.kind === kind)?.area ?? 0
    if (area <= AREA_LIMIT / 2) messages.push(`now correct: remove it from #${issue} in vcarveLetteringKnown.json`)
  }
  return { status: messages.length > 0 ? 'wrong' : excused ? 'known' : 'correct', messages }
}
