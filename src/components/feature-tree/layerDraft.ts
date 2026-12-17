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

import { create } from 'zustand'
import type { BandEdit } from '../../store/helpers/bandEdits'
import type { Project } from '../../types/project'

export type Draft = Extract<BandEdit, { action: 'apply' }> & { source: Project }

// Stock and the 3D handles edit the same draft. Only Apply changes the project.
export const useLayerDraft = create<{ draft: Draft | null }>(() => ({ draft: null }))
