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

/** Which edges of a scroll box have content beyond them: 'top', 'bottom', both or ''. */
export function scrollMore(scrollTop: number, clientHeight: number, scrollHeight: number): string {
  const edges: string[] = []
  if (scrollTop > 1) edges.push('top')
  if (scrollTop + clientHeight < scrollHeight - 1) edges.push('bottom')
  return edges.join(' ')
}

/**
 * Mark a scroll box with `data-scroll-more` while content lies above or below
 * its visible area, so the scroll buttons for that edge can show (#1435). Only data attributes
 * are written: the box may be a React-owned element whose className React
 * would overwrite. Content can grow without the box resizing (a disclosure
 * opening), so subtree mutations are watched as well as size and scroll.
 */
export function watchScrollEdges(box: HTMLElement): () => void {
  let frame = 0
  const update = () => {
    frame = 0
    const more = scrollMore(box.scrollTop, box.clientHeight, box.scrollHeight)
    if (more) box.setAttribute('data-scroll-more', more)
    else box.removeAttribute('data-scroll-more')
  }
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update)
  }
  box.setAttribute('data-scroll-edges', '')
  update()
  box.addEventListener('scroll', schedule, { passive: true })
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
  resize?.observe(box)
  const mutation = typeof MutationObserver === 'undefined' ? null : new MutationObserver(schedule)
  mutation?.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded', 'open', 'hidden', 'data-filter-hidden', 'style', 'class'] })
  return () => {
    if (frame) cancelAnimationFrame(frame)
    box.removeEventListener('scroll', schedule)
    resize?.disconnect()
    mutation?.disconnect()
    box.removeAttribute('data-scroll-edges')
    box.removeAttribute('data-scroll-more')
  }
}
