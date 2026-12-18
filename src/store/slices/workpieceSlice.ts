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

import { pairedStock } from '../helpers/shapedSource'

import type { StateCreator } from 'zustand'
import { convertProjectUnits } from '../../utils/units'
import { rebuildCannedShapeModels } from '../../cannedShapes/model'
import {
  getStockBounds,
  isRoundStock,
  normalizeRoundStock,
  rectProfile,
  stockFromFeature,
  type FeatureInstance,
  type Project,
  type Stock,
} from '../../types/project'
import { isSquareStock, normalizeSquareStock } from '../../types/barStock'
import { activeFace, originPlacementFromStock } from '../helpers/activeFace'
import { projectWithStockShape, toBlockStock } from '../helpers/stockShape'
import type { ProjectStore } from '../types'
import { nextPlacementSession } from '../helpers/ids'
import { cloneProject, projectsEqual, syncFeatureTreeProject } from '../helpers/normalize'
import { resolveFeatureInstance } from '../helpers/resolveFeatures'
import { sanitizeSelection } from './selectionSlice'

export type WorkpieceSlice = Pick<
  ProjectStore,
  | 'setCreationTarget'
  | 'setStock'
  | 'setStockAndOrigin'
  | 'setStockShape'
  | 'setShapedStock'
  | 'setStockSourceFeature'
  | 'enterStockSketchEdit'
  | 'setRectStockDimension'
  | 'setGrid'
  | 'setUnits'
  | 'setOrigin'
  | 'startPlaceOrigin'
  | 'placeOriginAt'
>

/**
 * A written stock keeps a square blank canonical: its across width is always
 * the physical side, on the existing centreline (#1016 C2-S2). A block or a
 * round bar is returned untouched, byte-identically.
 */
function canonicalStock(stock: Stock): Stock {
  return isSquareStock(stock) ? normalizeSquareStock(stock) : stock
}

export function createWorkpieceSlice(
  set: Parameters<StateCreator<ProjectStore>>[0],
): WorkpieceSlice {

  return {
    setCreationTarget: (target) =>
      set(() => ({
        creationTarget: target,
        pendingAdd: null,
      })),

    setOrigin: (origin) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          origin,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    startPlaceOrigin: () =>
      set((s) => ({
        pendingAdd: { shape: 'origin', session: nextPlacementSession() },
        pendingMove: null,
        pendingTransform: null,
        sketchEditSession: null,
        selection: {
          ...s.selection,
          selectedFeatureId: null,
          selectedFeatureIds: [],
          selectedNode: { type: 'origin' },
          mode: 'feature',
          hoveredFeatureId: null,
          activeControl: null,
        },
      })),

    placeOriginAt: (point) =>
      set((s) => {
        // The origin is stored relative to the face that is up (issue #945).
        const placed = originPlacementFromStock(s.project, point)
        const nextProject = {
          ...s.project,
          origin: {
            ...s.project.origin,
            x: placed.x,
            y: placed.y,
          },
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        return {
          project: nextProject,
          pendingAdd: null,
          pendingTransform: null,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    setStock: (stock) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          stock: canonicalStock(stock),
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    /**
     * Set the stock and the machine origin together, as one undo step. Switching
     * between a block and a bar moves both — a block's corner origin sits in the
     * air on a bar — so the two must never history separately.
     */
    setStockAndOrigin: (stock, origin) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          stock: canonicalStock(stock),
          origin,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    /**
     * Switch the stock between a block and a round bar as one undo step: the
     * origin follows the new shape, a bar gains a chuck, and a block loses
     * every chuck and tailstock. A removed clamp is dropped from the selection
     * the way `deleteClamp` drops it.
     */
    setStockShape: (shape) =>
      set((s) => {
        const edited = projectWithStockShape(s.project, shape)
        if (edited === s.project) {
          return {}
        }
        const nextProject = {
          ...edited,
          meta: { ...edited.meta, modified: new Date().toISOString() },
        }
        const removedClamp = s.project.clamps.some((clamp) => !nextProject.clamps.includes(clamp))
        const selection = removedClamp ? sanitizeSelection(nextProject, s.selection) : s.selection
        if (s.history.transactionStart) {
          return { project: nextProject, selection }
        }
        return {
          project: nextProject,
          selection,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    setShapedStock: (top, side, alignment) => set(s => {
      const next = pairedStock(s.project, top, side, alignment)
      if (typeof next === 'string') return {}
      return { project: syncFeatureTreeProject(next), history: {
        past: [...s.history.past, cloneProject(s.project)].slice(-100), future: [], transactionStart: null,
      } }
    }),

    /**
     * Set a feature as the stock source. The feature is removed from project.features
     * and its geometry is used as the stock profile/thickness.
     * Pass null to reset to rectangle stock (restores the feature to the tree).
     *
     * This is a single undo-able action that captures full before/after state.
     */
    setStockSourceFeature: (featureId: string | null) =>
      set((s) => {
        if (featureId === null) {
          // Reset to rectangle stock
          if (!s.project.stock.sourceFeatureId && !s.project.stock.sourceFeature) {
            return {} // Already rectangle stock, no-op
          }

          const restoredFeature = s.project.stock.sourceFeature
          if (!restoredFeature) return {}

          const stockBounds = getStockBounds(s.project.stock)
          const width = stockBounds.maxX - stockBounds.minX
          const height = stockBounds.maxY - stockBounds.minY
          const rectW = Math.max(width, 1)
          const rectH = Math.max(height, 1)

          const nextStock = {
            ...toBlockStock(s.project.stock),
            profile: rectProfile(stockBounds.minX, stockBounds.minY, rectW, rectH),
            shaped: undefined,
            sourceFeatureId: null as string | null | undefined,
            sourceFeature: null as FeatureInstance | null | undefined,
          }

          const nextProject = syncFeatureTreeProject({
            ...s.project,
            stock: nextStock,
            features: [...s.project.features, restoredFeature, ...(s.project.stock.shaped ? [s.project.stock.shaped.side] : [])],
            meta: { ...s.project.meta, modified: new Date().toISOString() },
          })

          if (projectsEqual(nextProject, s.project)) {
            return {}
          }
          if (s.history.transactionStart) {
            return { project: nextProject }
          }
          return {
            project: nextProject,
            history: {
              past: [...s.history.past, cloneProject(s.project)].slice(-100),
              future: [],
              transactionStart: null,
            },
          }
        }

        if (s.project.stock.shaped) return {}
        // Set a feature as stock source
        const featureInstance = s.project.features.find((f) => f.id === featureId)
        const feature = resolveFeatureInstance(s.project, featureId)
        if (!featureInstance || !feature) return {}
        if (!feature.sketch.profile.closed) return {} // Only closed profiles can be stock

        // If another feature is already the stock source, restore it first
        let features = s.project.features
        // A feature stock is a block: a bar is never derived from a feature.
        let stock = toBlockStock(s.project.stock)

        if (stock.sourceFeature && stock.sourceFeatureId) {
          // Restore old source feature to features array
          features = [...features, stock.sourceFeature]
        }

        // Remove the new source feature from features and tree
        features = features.filter((f) => f.id !== featureId)
        const featureTree = s.project.featureTree.filter(
          (entry) => !(entry.type === 'feature' && entry.featureId === featureId)
        )

        // Build stock from feature
        const newStock = stockFromFeature(feature)
        stock = {
          ...stock,
          profile: newStock.profile,
          thickness: newStock.thickness,
          sourceFeatureId: feature.id,
          sourceFeature: featureInstance,
        }

        const nextProject = syncFeatureTreeProject({
          ...s.project,
          stock,
          features,
          featureTree,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        })

        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    /**
     * Enter sketch edit mode for the stock source feature.
     * Temporarily adds the source feature back to project.features and project.featureTree
     * so that mutation actions (moveFeatureControl, insertFeaturePoint, etc.) can find and edit it.
     * The feature is removed from features/tree on applySketchEdit (handled in selectionSlice).
     */
    enterStockSketchEdit: (featureId: string) =>
      set((s) => {
        const stock = s.project.stock
        const feature = stock.shaped?.side.id === featureId ? stock.shaped.side
          : stock.sourceFeatureId === featureId ? stock.sourceFeature : null
        if (!feature) return {}

        // Temporarily add the feature to features array and feature tree for editing
        const nextProject = syncFeatureTreeProject({
          ...s.project,
          // Invalidate cached paths even before the first draft mutation.
          stock: stock.shaped ? { ...stock } : stock,
          features: [...s.project.features, stock.shaped ? { ...feature, authoringFace: activeFace(s.project) } : feature],
          featureTree: [...s.project.featureTree, { type: 'feature' as const, featureId: feature.id }],
        })

        return {
          project: nextProject,
          pendingTransform: null,
          pendingOffset: null,
          selection: {
            ...s.selection,
            selectedFeatureId: featureId,
            selectedFeatureIds: [featureId],
            selectedNode: { type: 'feature', featureId },
            mode: 'sketch_edit',
            sketchEditTool: null,
            activeControl: null,
          },
          sketchEditSession: {
            entityType: 'feature',
            entityId: featureId,
            snapshot: cloneProject(s.project),
            pastLength: s.history.past.length,
          },
          pendingConstraint: null,
        }
      }),

    /**
     * Resize rectangular stock by changing one dimension while holding the
     * opposite side fixed. Only valid when the stock has no sourceFeatureId
     * and its profile is a simple axis-aligned rectangle (4 line segments).
     * Non-positive values are rejected.
     */
    setRectStockDimension: (axis, value, heldSide) =>
      set((s) => {
        // Only rectangular stock without a source feature
        if (s.project.stock.sourceFeatureId) return {}

        const segs = s.project.stock.profile.segments
        if (segs.length !== 4 || !segs.every((seg) => seg.type === 'line')) return {}

        if (value <= 0) return {}

        const bounds = getStockBounds(s.project.stock)
        const currentWidth = bounds.maxX - bounds.minX
        const currentHeight = bounds.maxY - bounds.minY

        let newMinX = bounds.minX
        let newMinY = bounds.minY
        let newW = currentWidth
        let newH = currentHeight

        if (axis === 'width') {
          newW = value
          if (heldSide === 'left') {
            // Keep left (minX) fixed, adjust maxX
          } else {
            // Hold right: keep maxX fixed, adjust minX
            newMinX = bounds.maxX - value
          }
        } else {
          newH = value
          if (heldSide === 'top') {
            // Keep top (minY) fixed, adjust maxY
          } else {
            // Hold bottom: keep maxY fixed, adjust minY
            newMinY = bounds.maxY - value
          }
        }

        const nextStock: Stock = isRoundStock(s.project.stock)
          ? normalizeRoundStock({
              ...s.project.stock,
              // A change across the bar's axis is a diameter change; along it is
              // a length change. Either way the held side stays where it is.
              thickness: (s.project.stock.axis === 'x' ? axis === 'height' : axis === 'width')
                ? value
                : s.project.stock.thickness,
              profile: rectProfile(newMinX, newMinY, newW, newH),
            })
          : isSquareStock(s.project.stock)
            ? normalizeSquareStock({
                ...s.project.stock,
                // The same rule for a square blank: across is the physical side
                // (and so the Z extent), along is the length.
                thickness: (s.project.stock.axis === 'x' ? axis === 'height' : axis === 'width')
                  ? value
                  : s.project.stock.thickness,
                profile: rectProfile(newMinX, newMinY, newW, newH),
              })
            : {
                ...s.project.stock,
                profile: rectProfile(newMinX, newMinY, newW, newH),
              }

        const nextProject = {
          ...s.project,
          stock: nextStock,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }

        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    setGrid: (grid) =>
      set((s) => {
        const nextProject = {
          ...s.project,
          grid,
          meta: { ...s.project.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          return { project: nextProject }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),

    setUnits: (units, mode) =>
      set((s) => {
        if (s.project.meta.units === units) {
          return {}
        }

        // Parameters converted with the frame; the derived mesh must follow
        // them in the same write (#1112 A2).
        const convertUnitsOf = (project: Project): Project => (mode === 'convert'
          ? rebuildCannedShapeModels(convertProjectUnits(project, units))
          : { ...project, meta: { ...project.meta, units } })
        const convertedProject = convertUnitsOf(s.project)
        const nextProject = {
          ...convertedProject,
          meta: { ...convertedProject.meta, modified: new Date().toISOString() },
        }
        if (projectsEqual(nextProject, s.project)) {
          return {}
        }
        if (s.history.transactionStart) {
          // An open transaction holds the state a Cancel puts back — a live
          // canned-shape preview, a drag (#1112 F1). It converts with the
          // project, otherwise cancelling the edit would also revert the unit
          // switch the user just made.
          return {
            project: nextProject,
            history: {
              ...s.history,
              transactionStart: convertUnitsOf(s.history.transactionStart),
            },
          }
        }
        return {
          project: nextProject,
          history: {
            past: [...s.history.past, cloneProject(s.project)].slice(-100),
            future: [],
            transactionStart: null,
          },
        }
      }),
  }
}
