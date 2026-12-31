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

import { useToolbarExpanded } from './toolbarExpanded'

/**
 * The short name beside an icon while the left toolbar is expanded. It is
 * hidden from assistive technology because the button already has a longer
 * accessible name, which must not change with the view (issue #1594).
 */
export function ToolbarName({ name }: { name?: string }) {
  const expanded = useToolbarExpanded()
  if (!expanded || !name) return null
  return <span className="toolbar-name" aria-hidden="true">{name}</span>
}
