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
 * Faster queues for clipper-lib (#1599). Importing this module installs them.
 *
 * Clipper keeps its local minima and scanbeams in sorted linked lists and walks
 * them from the start on every insert, so an outline set with thousands of
 * vertices spends much of its time there. Here the minima are sorted once per
 * `Reset`, and the scanbeams live in a heap. Both hand Clipper the same items in
 * the same order, ties included, so its output is identical. Code that uses
 * Clipper without importing this module only runs slower.
 */

import ClipperLib from 'clipper-lib'

interface LocalMinimum {
  Y: number
  Next: LocalMinimum | null
}

interface ClipperInternals {
  m_MinimaList: LocalMinimum | null
  pendingMinima?: LocalMinimum[]
  /** Largest first. */
  scanHeap?: number[]
  InsertLocalMinima(minimum: LocalMinimum): void
  InsertScanbeam(y: number): void
  PopScanbeam(out: { v: number }): boolean
  Reset(): void
  DisposeLocalMinimaList(): void
}

/** Add `y` to the heap. */
export function pushScanbeam(heap: number[], y: number): void {
  let i = heap.length
  heap.push(y)
  while (i > 0) {
    const parent = (i - 1) >> 1
    if (heap[parent] >= y) break
    heap[i] = heap[parent]
    i = parent
  }
  heap[i] = y
}

/** Remove and return the largest entry, and every copy of it. The heap must not be empty. */
export function popScanbeam(heap: number[]): number {
  const top = heap[0]
  do {
    const moved = heap.pop() as number
    const count = heap.length
    if (count === 0) break
    let i = 0
    for (;;) {
      let child = 2 * i + 1
      if (child >= count) break
      if (child + 1 < count && heap[child + 1] > heap[child]) child += 1
      if (heap[child] <= moved) break
      heap[i] = heap[child]
      i = child
    }
    heap[i] = moved
  } while (heap[0] === top)
  return top
}

/** Clipper's list order: highest Y first, and of equal ones the latest added first. */
function linkPendingMinima(clipper: ClipperInternals): void {
  const pending = clipper.pendingMinima
  if (!pending || pending.length === 0) return
  const all = pending.reverse()
  for (let node = clipper.m_MinimaList; node !== null; node = node.Next) all.push(node)
  all.sort((a, b) => b.Y - a.Y)
  for (let i = 0; i < all.length; i += 1) all[i].Next = all[i + 1] ?? null
  clipper.m_MinimaList = all[0]
  clipper.pendingMinima = undefined
}

function install(prototype: ClipperInternals): void {
  const reset = prototype.Reset
  const dispose = prototype.DisposeLocalMinimaList
  prototype.InsertLocalMinima = function (minimum) {
    if (this.pendingMinima) this.pendingMinima.push(minimum)
    else this.pendingMinima = [minimum]
  }
  prototype.InsertScanbeam = function (y) {
    if (!this.scanHeap) this.scanHeap = []
    pushScanbeam(this.scanHeap, y)
  }
  prototype.PopScanbeam = function (out) {
    if (!this.scanHeap || this.scanHeap.length === 0) {
      out.v = 0
      return false
    }
    out.v = popScanbeam(this.scanHeap)
    return true
  }
  prototype.Reset = function () {
    linkPendingMinima(this)
    if (this.scanHeap) this.scanHeap.length = 0
    reset.call(this)
  }
  prototype.DisposeLocalMinimaList = function () {
    this.pendingMinima = undefined
    dispose.call(this)
  }
}

// clipper-lib copies ClipperBase's methods onto Clipper instead of linking them.
const { ClipperBase, Clipper } = ClipperLib as unknown as Record<'ClipperBase' | 'Clipper', { prototype: ClipperInternals }>
install(ClipperBase.prototype)
install(Clipper.prototype)
