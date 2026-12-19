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

import { matchesFilter } from './filterMatch'

const cases: [string, string, boolean][] = [
  ['', '', true],
  ['Clamp clear XY', '  \t ', true],
  ['', 'bolt', false],
  ['Bolt hole', 'bol', true],
  ['Clamp clear XY', ' xy  CLam\tp ', true],
  ['Clamp clear Z', 'clamp xy', false],
  ['Épaisseur du brut', 'brut ÉPAI', true],
  ['区域 2', '2 区', true],
  ['A[1] + B', '[1] +', true],
  ['Bolt hole', 'b.*t', false],
]

for (const [label, query, expected] of cases) {
  if (matchesFilter(label, query) !== expected) {
    throw new Error(`Expected ${JSON.stringify(query)} against ${JSON.stringify(label)} to return ${expected}`)
  }
}
