/**
 * Touch-screen polish that has to be a listener rather than CSS.
 *
 * A long press on Android opens the browser's own context sheet ("Download
 * image", "Share", "Open in new tab") over whatever was pressed: album art,
 * a song row, a card. In a music app that is never what the finger meant.
 * Text entry keeps its menu (paste, select all), as does anything that opts
 * back in with `data-allow-context-menu`.
 */
export function installTouchPolish(): void {
  const coarse = window.matchMedia('(pointer: coarse)')
  document.addEventListener('contextmenu', (event) => {
    if (!coarse.matches) return
    const target = event.target
    if (!(target instanceof Element)) return
    if (target.closest('input, textarea, [contenteditable="true"], [data-allow-context-menu]')) return
    event.preventDefault()
  })
}
