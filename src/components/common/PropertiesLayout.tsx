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

import { useContext, type ReactNode } from 'react'
import { PropertiesExpandedContext } from './propertiesExpandedContext'

interface LayoutProps {
  expanded?: boolean
  className?: string
  children: ReactNode
  status?: ReactNode
  footer?: ReactNode
  'data-testid'?: string
}

/** Keep a single reading order. Only the group flow participates in columns. */
export function PropertiesLayout({ expanded, className = '', children, status, footer, ...props }: LayoutProps) {
  const inDialog = useContext(PropertiesExpandedContext)
  return (
    <div {...props} className={`properties-panel properties-layout ${className}`.trim()}
      data-expanded={expanded ?? inDialog}>
      {status}
      <div className="properties-layout-flow">{children}</div>
      {footer}
    </div>
  )
}

interface GroupProps {
  title?: string
  className?: string
  startColumn?: boolean
  children: ReactNode
  'data-testid'?: string
}

/** Omit a conditional group as a whole, including its heading and preferred break. */
export function PropertiesGroup({ title, className = '', startColumn, children, ...props }: GroupProps) {
  return (
    <div {...props} className={`properties-group properties-layout-group ${className}`.trim()}
      data-start-column={startColumn || undefined}>
      {title && <h3 className="properties-layout-title">{title}</h3>}
      {children}
    </div>
  )
}
