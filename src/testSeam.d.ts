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
 * Compile-time switch for the Playwright test seam, set by `define` in
 * `vite.config.ts`: `true` in the dev server and the `vite build --mode e2e`
 * bundle, `false` in release builds, where every guarded block folds away
 * (#1357). It replaces `import.meta.env.DEV` for seam code, so the e2e bundle
 * can keep the seam while React and the rest of the app build as production.
 */
declare const __PC_TEST_SEAM__: boolean
