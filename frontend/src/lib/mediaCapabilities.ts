/** iOS / iPadOS route media volume to hardware keys — HTMLAudioElement.volume is ignored. */
export function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  )
}

export function supportsSoftwareVolume(): boolean {
  return !isIOS()
}

/** Tell iOS Safari this page is a music player (enables background audio). */
export function configureIOSAudioSession(): void {
  if (!isIOS()) return
  const nav = navigator as Navigator & {
    audioSession?: { type: string }
  }
  if (nav.audioSession) {
    nav.audioSession.type = 'playback'
  }
}
