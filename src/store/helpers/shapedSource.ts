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

import type { Project } from '../../types/project'
import { shapeFromProfiles, type Alignment, type ShapeError } from '../../engine/shapedStock'
import { resolveFeatureRow } from './resolveFeatures'
import { originAfterStockEdit } from './stockShape'

export function pairedStock(project: Project, topId: string, sideId: string, alignment: Alignment): Project | ShapeError {
  const { stock, features } = project
  // Earlier previews could save both. Allow their existing sources to
  // resolve on load, but never convert a stack of flat blanks to Shaped.
  if (project.bands && !stock.shaped) return 'layers'
  const top = features.find(f => f.id === topId) ?? stock.sourceFeature
  const side = features.find(f => f.id === sideId) ?? stock.shaped?.side
  if (!top || !side || top.id !== topId || side.id !== sideId || topId === sideId ||
    project.meta.projectType !== 'milling' || (stock.shape && stock.shape !== 'block')) return 'source'
  const a = resolveFeatureRow(project, top)
  const b = resolveFeatureRow(project, side)
  if (!a || !b || a.kind === 'stl' || b.kind === 'stl' ||
    project.operations.some(op => op.target.source === 'features' && op.target.featureIds.some(id => id === topId || id === sideId))) return 'source'
  const result = shapeFromProfiles(a.sketch.profile, b.sketch.profile, side, alignment, project.bands?.splits)
  if (typeof result === 'string') return result
  const updated = { ...stock, ...result, profile: a.sketch.profile, sourceFeatureId: top.id,
    sourceFeature: stock.sourceFeature ? { ...top, authoringFace: stock.sourceFeature.authoringFace } : top,
    shaped: { ...result.shaped, side: stock.shaped ? { ...side, authoringFace: stock.shaped.side.authoringFace } : side },
  }
  return { ...project, version: '3.7', stock: updated,
    origin: originAfterStockEdit(project.origin, stock, updated),
    features: features.filter(f => f.id !== topId && f.id !== sideId),
    featureTree: project.featureTree.filter(e => e.type !== 'feature' || (e.featureId !== topId && e.featureId !== sideId)),
  }
}

export function refreshedStock(project: Project) {
  const { sourceFeatureId, shaped } = project.stock
  if (!shaped || !sourceFeatureId) return 'source' as const
  return pairedStock(project, sourceFeatureId, shaped.side.id, shaped)
}
