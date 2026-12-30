import { Suspense, lazy, useState } from 'react'
import { DirectView } from './views/DirectView'

// Chargé seulement à la demande : l'ancien suivi envoie une requête IA dès son ouverture.
const App = lazy(() => import('./App'))

export default function Root() {
  const [tracker, setTracker] = useState(false)
  if (!tracker) return <DirectView onOpenTracker={() => setTracker(true)} />
  return (
    <Suspense fallback={<p className="p-6 text-center">Chargement…</p>}>
      <button type="button" onClick={() => setTracker(false)} className="min-h-11 px-5 text-sm font-semibold underline">
        Retour à ma séance
      </button>
      <App />
    </Suspense>
  )
}
