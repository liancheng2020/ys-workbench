import ysLogoUrl from './assets/ys-logo.png'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the workspace mark at the size its host surface asks for.
 * @param props - Host-supplied mark presentation.
 * @returns the square mark image.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return (
    <img
      src={ysLogoUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      style={{ display: 'block', objectFit: 'contain' }}
    />
  )
}

/**
 * Render the workspace name without its independently slotted mark.
 * @returns the workspace name text.
 */
export function OfficialBrandName() {
  return <span>ys工作台</span>
}
