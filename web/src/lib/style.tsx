import React, { useState } from 'react'

/**
 * Porting toolkit for the Claude Design hi-fi exports.
 *
 * The exports use inline `style="a:b;c:d"` strings + `style-hover="..."` +
 * raw inline SVG. To reproduce them faithfully with minimal translation:
 *   - `s()` parses an exact inline-style string into a React style object.
 *   - `<Hoverable>` reproduces `style-hover` (React can't do :hover inline).
 *   - `<RawSvg>` renders an exact `<svg>…</svg>` string via display:contents
 *     so the icon stays the real (flex) child — pixel-identical, zero rewrite.
 */

export type CSS = React.CSSProperties

/** Parse an inline CSS string ("display:flex;gap:8px") into a React style object.
 *  Custom properties (--x) are preserved; other props are camelCased. Results are
 *  cached per string and frozen, since every render re-parses the same literals:
 *  spread one (`{ ...s(x), color }`) to derive a variant, never mutate it. */
const parsed = new Map<string, CSS>()
const EMPTY_CSS: CSS = Object.freeze({})

export function s(css?: string): CSS {
  if (!css) return EMPTY_CSS
  const hit = parsed.get(css)
  if (hit) return hit
  const out: Record<string, string> = {}
  for (const decl of css.split(';')) {
    const i = decl.indexOf(':')
    if (i < 0) continue
    const rawProp = decl.slice(0, i).trim()
    if (!rawProp) continue
    const val = decl.slice(i + 1).trim()
    const prop = rawProp.startsWith('--')
      ? rawProp
      : rawProp.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())
    out[prop] = val
  }
  const style = Object.freeze(out) as CSS
  parsed.set(css, style)
  return style
}

/**
 * Expand a `border: "<width> <style> <color>"` shorthand into longhand
 * borderWidth/borderStyle/borderColor. `Hoverable` often toggles only the border
 * *color* on hover (base `border:1px solid X`, hover `border-color:Y`); having the
 * `border` shorthand in one render and a `borderColor` longhand in the next trips
 * React's shorthand/longhand conflict warning. Normalising to longhand in every
 * render keeps the property set consistent and silences it (visual result is
 * identical). Only the common 3-token form is expanded; anything else is left as-is.
 */
function expandBorderShorthand(st: Record<string, unknown>): CSS {
  const b = st.border
  if (typeof b === 'string') {
    const i1 = b.indexOf(' ')
    const i2 = i1 >= 0 ? b.indexOf(' ', i1 + 1) : -1
    if (i2 > 0) {
      if (st.borderWidth == null) st.borderWidth = b.slice(0, i1)
      if (st.borderStyle == null) st.borderStyle = b.slice(i1 + 1, i2)
      if (st.borderColor == null) st.borderColor = b.slice(i2 + 1)
      delete st.border
    }
  }
  return st as CSS
}

type HoverableProps = {
  as?: React.ElementType
  /** base inline-style string (the export's `style="…"`) */
  base?: string
  /** hover inline-style string (the export's `style-hover="…"`) */
  hover?: string
  /** extra style object merged last */
  style?: CSS
  /** The onClick is a mouse convenience for a row that holds its own controls:
   *  the row gets no button role, and one child carries it via `rowKey()`. */
  pointerOnly?: boolean
  children?: React.ReactNode
} & Omit<React.HTMLAttributes<HTMLElement>, 'style'>
// `aria-label` (and every other ARIA/HTML attribute) passes through via the
// HTMLAttributes rest props.

/** Reproduces `style="BASE" style-hover="HOVER"`.
 *
 * Accessibility: the exports render clickable *divs/spans*, and swapping them
 * for real `<button>`s would risk layout drift across dozens of call sites.
 * Instead, when an `onClick` is present the element gets `role="button"`,
 * `tabIndex=0`, a pointer cursor (unless the style already sets one) and
 * Enter/Space keyboard activation — visually identical, keyboard-operable. */
export function Hoverable({
  as,
  base,
  hover,
  style,
  pointerOnly,
  children,
  onMouseEnter,
  onMouseLeave,
  onClick,
  onKeyDown,
  ...rest
}: HoverableProps) {
  const [h, setH] = useState(false)
  const El: React.ElementType = as ?? 'div'
  const merged = expandBorderShorthand({ ...s(base), ...(h && hover ? s(hover) : {}), ...style })
  if (onClick && merged.cursor == null) merged.cursor = 'pointer'
  const asButton = !!onClick && !pointerOnly
  return (
    <El
      {...(asButton ? { role: 'button', tabIndex: 0 } : {})}
      {...rest}
      onClick={onClick}
      onMouseEnter={(e: React.MouseEvent<HTMLElement>) => {
        setH(true)
        onMouseEnter?.(e)
      }}
      onMouseLeave={(e: React.MouseEvent<HTMLElement>) => {
        setH(false)
        onMouseLeave?.(e)
      }}
      onKeyDown={(e: React.KeyboardEvent<HTMLElement>) => {
        onKeyDown?.(e)
        if (asButton) activateOnKey(e)
      }}
      style={merged}
    >
      {children}
    </El>
  )
}

/** Enter/Space clicks the element itself; a keydown bubbling up from a nested control is left alone, as on a native button. */
export function activateOnKey(e: React.KeyboardEvent<HTMLElement>): void {
  if (!e.defaultPrevented && e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault() // Space would otherwise scroll the page
    e.currentTarget.click()
  }
}

/** Keyboard access for a clickable span/div that isn't a Hoverable: `<span {...press(fn)}>`.
 *  Pass `pressed` for a toggle or one option of a pill group. */
export function press(onClick: React.MouseEventHandler<HTMLElement>, pressed?: boolean) {
  return {
    role: 'button',
    tabIndex: 0,
    onClick,
    onKeyDown: activateOnKey,
    ...(pressed === undefined ? {} : { 'aria-pressed': pressed }),
  }
}

/** A clickable row whose own controls (toggles, checkboxes, inputs) sit inside it
 *  can't itself be a button: a button may not contain another interactive element.
 *  So the row keeps a plain onClick for the mouse, and one child that holds no
 *  control — usually its title — becomes the keyboard/screen-reader button:
 *  `<div onClick={select}><span {...rowKey()}>Name</span><span {...press(toggle)}/></div>`.
 *  Activating it clicks the child, and the click bubbles up to the row's handler. */
export function rowKey(attrs?: { 'aria-pressed'?: boolean; 'aria-expanded'?: boolean; 'aria-current'?: 'true' }) {
  return { role: 'button', tabIndex: 0, onKeyDown: activateOnKey, ...attrs }
}

/** Render an exact inline-SVG string. `display:contents` keeps the <svg> as the
 *  effective layout child so surrounding flex/gap is unchanged. */
export function RawSvg({
  html,
  style,
  className,
}: {
  html: string
  style?: CSS
  className?: string
}) {
  return (
    <span
      className={className}
      style={{ display: 'contents', ...style }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
