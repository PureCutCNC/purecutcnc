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

import assert from 'node:assert/strict'
import { test } from 'node:test'
import ClipperLib from 'clipper-lib'

interface Point { X: number; Y: number }
interface ClipperInstance {
  AddPaths(paths: Point[][], type: number, closed: boolean): void
  Execute(type: number, solution: unknown, subjectFill: number, clipFill: number): boolean
  Clear(): void
}
interface OffsetInstance {
  AddPaths(paths: Point[][], join: number, end: number): void
  Execute(solution: Point[][], delta: number): void
}
type Prototype = Record<string, unknown>
const lib = ClipperLib as unknown as {
  ClipperBase: { prototype: Prototype }
  Clipper: { new (): ClipperInstance; prototype: Prototype }
  ClipperOffset: new () => OffsetInstance
}
const METHODS = ['InsertLocalMinima', 'InsertScanbeam', 'PopScanbeam', 'Reset', 'DisposeLocalMinimaList']
const pick = (from: Prototype): Prototype => Object.fromEntries(METHODS.map((name) => [name, from[name]]))

// Clipper's own methods, taken before the module under test replaces them.
const original = { base: pick(lib.ClipperBase.prototype), clipper: pick(lib.Clipper.prototype) }
const { popScanbeam, pushScanbeam } = await import('./clipperQueues')
const faster = { base: pick(lib.ClipperBase.prototype), clipper: pick(lib.Clipper.prototype) }

function using<T>(methods: typeof original, run: () => T): T {
  Object.assign(lib.ClipperBase.prototype, methods.base)
  Object.assign(lib.Clipper.prototype, methods.clipper)
  try {
    return run()
  } finally {
    Object.assign(lib.ClipperBase.prototype, faster.base)
    Object.assign(lib.Clipper.prototype, faster.clipper)
  }
}

function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

/** Outlines on a coarse grid, so many vertices share a height and edges overlap. */
function outlines(next: () => number, count: number, size: number): Point[][] {
  return Array.from({ length: count }, () => {
    const x = Math.floor(next() * size)
    const y = Math.floor(next() * size)
    return Array.from({ length: 3 + Math.floor(next() * 8) }, () => ({
      X: (x + Math.floor(next() * 12)) * 100,
      Y: (y + Math.floor(next() * 12)) * 100,
    }))
  })
}

test('importing the module replaces the methods on both Clipper classes', () => {
  for (const name of METHODS) {
    assert.notEqual(faster.base[name], original.base[name], name)
    assert.notEqual(faster.clipper[name], original.clipper[name], name)
  }
})

test('scanbeams come out highest first, each height once', () => {
  const next = random(1599)
  for (let round = 0; round < 200; round += 1) {
    const heap: number[] = []
    const added = new Set<number>()
    const popped: number[] = []
    for (let i = 0; i < 1 + round; i += 1) {
      const y = Math.floor(next() * 60) - 30
      added.add(y)
      pushScanbeam(heap, y)
    }
    while (heap.length > 0) popped.push(popScanbeam(heap))
    assert.deepEqual(popped, [...added].sort((a, b) => b - a))
  }
})

test('unions, differences, intersections and xors match the original lists', () => {
  const next = random(7)
  let vertices = 0
  for (let round = 0; round < 150; round += 1) {
    const subject = outlines(next, 1 + Math.floor(next() * 25), 40)
    const clip = outlines(next, 1 + Math.floor(next() * 25), 40)
    for (let type = 0; type < 4; type += 1) {
      for (const fill of [0, 1]) {
        const run = (): Point[][] => {
          const clipper = new lib.Clipper()
          clipper.AddPaths(subject, 0, true)
          clipper.AddPaths(clip, 1, true)
          const solution: Point[][] = []
          assert.equal(clipper.Execute(type, solution, fill, fill), true)
          return solution
        }
        const expected = using(original, run)
        assert.deepEqual(run(), expected)
        for (const path of expected) vertices += path.length
      }
    }
  }
  assert.ok(vertices > 10000, `compared ${vertices} vertices`)
})

test('offsets match the original lists', () => {
  const next = random(11)
  for (let round = 0; round < 100; round += 1) {
    const paths = outlines(next, 1 + Math.floor(next() * 30), 40)
    for (const delta of [250, -120]) {
      const run = (): Point[][] => {
        const offset = new lib.ClipperOffset()
        offset.AddPaths(paths, 1, 0)
        const solution: Point[][] = []
        offset.Execute(solution, delta)
        return solution
      }
      assert.deepEqual(run(), using(original, run))
    }
  }
})

test('a Clipper that is run again, added to, and cleared matches the original lists', () => {
  const next = random(23)
  for (let round = 0; round < 60; round += 1) {
    const sets = [0, 1, 2].map(() => outlines(next, 1 + Math.floor(next() * 12), 25))
    const run = (): Point[][][] => {
      const clipper = new lib.Clipper()
      const results: Point[][][] = []
      const execute = (type: number): void => {
        const solution: Point[][] = []
        clipper.Execute(type, solution, 1, 1)
        results.push(solution)
      }
      clipper.AddPaths(sets[0], 0, true)
      execute(1)
      execute(1)
      clipper.AddPaths(sets[1], 1, true)
      execute(2)
      clipper.Clear()
      execute(1)
      clipper.AddPaths(sets[2], 0, true)
      execute(1)
      return results
    }
    assert.deepEqual(run(), using(original, run))
  }
})
