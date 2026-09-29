import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { registerServiceWorker } from './pwa'
import { watchForNewBuild } from './lib/appUpdate'
import { installGlassLight } from './lib/glass/light'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

registerServiceWorker()
// One environment light for every glass surface (see lib/glass/light.ts).
installGlassLight()
// A tab left open for days would otherwise keep running the build it started
// with, which reads as "the fix only works on my other computer".
watchForNewBuild()
