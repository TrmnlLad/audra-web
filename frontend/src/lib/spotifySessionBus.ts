type SpotifySessionListener = (detail: {
  code?: string
  message?: string
  reconnect?: boolean
}) => void

const listeners = new Set<SpotifySessionListener>()

export function onSpotifySessionError(listener: SpotifySessionListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function notifySpotifySessionError(detail: {
  code?: string
  message?: string
  reconnect?: boolean
}) {
  for (const listener of listeners) {
    listener(detail)
  }
}

export function clearSpotifySessionError() {
  notifySpotifySessionError({ code: 'cleared', reconnect: false })
}
