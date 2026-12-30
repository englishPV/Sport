import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { Check, Copy, Download, Loader2, Play, RotateCcw, Settings, Undo2, Upload } from 'lucide-react'
import { copyText } from '../core/clipboard'
import {
  SECTION_NAME,
  beginSession,
  finishSession,
  generateSession,
  latestSection,
  loadDirectState,
  planNext,
  pushBackup,
  readSession,
  saveDirectState,
  todayFr,
  tomorrowFr,
  usableNext,
  writeSession,
  type DirectState,
  type ThinkingChoice,
} from '../core/direct'
import { GeminiError, listGeminiModels, sanitizeApiKey } from '../core/geminiClient'

type Job = 'today' | 'next'

const CARD = 'rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900'
const FIELD =
  'w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-base dark:border-slate-700 dark:bg-slate-950'
const PRIMARY =
  'press flex min-h-16 w-full items-center justify-center gap-2 rounded-2xl bg-blue-600 px-4 text-lg font-bold text-white hover:bg-blue-700'
const SECONDARY =
  'press flex min-h-11 items-center justify-center gap-2 rounded-xl border border-slate-300 px-3 text-sm font-semibold disabled:opacity-40 dark:border-slate-700'
const MUTED = 'text-sm text-slate-600 dark:text-slate-400'

const messageOf = (err: unknown) => (err instanceof Error ? err.message : 'Erreur inattendue.')

export function DirectView({ onOpenTracker }: { onOpenTracker: () => void }) {
  const [state, setState] = useState<DirectState>(loadDirectState)
  const stateRef = useRef(state)
  const [showSettings, setShowSettings] = useState(false)
  const [job, setJob] = useState<Job | null>(null)
  const [waiting, setWaiting] = useState(false)
  const waitingRef = useRef(false)
  const [attempt, setAttempt] = useState(1)
  const [elapsed, setElapsed] = useState(0)
  const [failure, setFailure] = useState<{ job: Job; message: string } | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [models, setModels] = useState<string[]>([])
  const controllerRef = useRef<AbortController | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  /** Seul point d'écriture : la préparation en arrière-plan lit toujours le carnet à jour. */
  const update = (change: (current: DirectState) => DirectState) => {
    const next = change(stateRef.current)
    stateRef.current = next
    setState(next)
    if (!saveDirectState(next)) {
      setError('Le navigateur refuse d’enregistrer. Copie ton carnet avant de fermer la page.')
    }
  }
  const patch = (next: Partial<DirectState>) => update((current) => ({ ...current, ...next }))

  const setWait = (value: boolean) => {
    waitingRef.current = value
    setWaiting(value)
  }

  const stop = () => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setJob(null)
    setWait(false)
  }

  const work = async (kind: Job) => {
    if (controllerRef.current) return
    const controller = new AbortController()
    controllerRef.current = controller
    setJob(kind)
    setAttempt(1)
    setFailure(null)
    let prepareNext = false
    try {
      const { apiKey, model, thinking, notebook } = stateRef.current
      const dateFr = kind === 'today' ? todayFr() : tomorrowFr()
      const session = await generateSession({
        apiKey,
        model,
        thinking,
        notebook,
        dateFr,
        signal: controller.signal,
        onRetry: setAttempt,
      })
      if (controllerRef.current !== controller) return
      if (kind === 'today') {
        update((current) => beginSession(current, { ...session, dateFr }, dateFr))
        prepareNext = true
      } else {
        update((current) => ({ ...current, next: planNext(notebook, session, dateFr) }))
        const ready = usableNext(stateRef.current)
        if (waitingRef.current && ready) {
          update((current) => beginSession(current, ready, todayFr()))
          prepareNext = true
        }
      }
    } catch (err) {
      if (controllerRef.current !== controller) return
      if (!(err instanceof GeminiError && err.kind === 'cancelled')) {
        setFailure({ job: waitingRef.current ? 'today' : kind, message: messageOf(err) })
      }
    }
    controllerRef.current = null
    setJob(null)
    setWait(false)
    if (prepareNext) void work('next')
  }

  const start = () => {
    setError('')
    setNotice('')
    setFailure(null)
    const current = stateRef.current
    if (!sanitizeApiKey(current.apiKey) || !current.notebook.trim()) return
    const ready = usableNext(current)
    if (ready) {
      update((latest) => beginSession(latest, ready, todayFr()))
      void work('next')
    } else if (controllerRef.current) {
      setWait(true)
    } else {
      void work('today')
    }
  }

  const finish = () => {
    update((current) => ({
      ...current,
      notebook: finishSession(current.notebook, current.activeDate),
      activeDate: '',
      explanation: '',
    }))
    setNotice('Séance enregistrée dans ton carnet.')
    window.scrollTo?.({ top: 0 })
  }

  // Page fermée pendant la préparation : on la reprend à l'ouverture suivante.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const current = stateRef.current
      if (current.started && current.apiKey && !usableNext(current)) void work('next')
    }, 0)
    return () => {
      window.clearTimeout(timer)
      controllerRef.current?.abort()
      controllerRef.current = null
    }
    // Volontairement au montage uniquement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!job) return
    const startedAt = Date.now()
    setElapsed(0)
    const timer = window.setInterval(() => setElapsed(Math.round((Date.now() - startedAt) / 1000)), 1000)
    // Un écran qui se verrouille coupe la requête : on le garde allumé si possible.
    let lock: WakeLockSentinel | null = null
    let ended = false
    navigator.wakeLock
      ?.request('screen')
      .then((sentinel) => {
        if (ended) void sentinel.release()
        else lock = sentinel
      })
      .catch(() => undefined)
    return () => {
      ended = true
      window.clearInterval(timer)
      void lock?.release()
    }
  }, [job])

  const copyNotebook = async () => {
    setNotice((await copyText(state.notebook)) ? 'Carnet copié.' : 'Copie impossible : sélectionne le texte à la main.')
  }

  const download = () => {
    const url = URL.createObjectURL(new Blob([state.notebook], { type: 'text/plain;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'prompt.txt'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const replaceNotebook = (notebook: string, backups: string[]) => {
    stop()
    setFailure(null)
    patch({ notebook, backups, activeDate: '', explanation: '', next: null, started: false })
  }

  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const text = (await file.text()).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    if (!text.trim()) {
      setError('Ce fichier est vide.')
      return
    }
    setError('')
    replaceNotebook(text, pushBackup(stateRef.current.backups, stateRef.current.notebook))
    setNotice('Carnet importé.')
  }

  const undo = () => {
    const [previous, ...rest] = stateRef.current.backups
    if (previous === undefined) return
    if (!window.confirm('Revenir au carnet d’avant la dernière séance ou le dernier import ?')) return
    replaceNotebook(previous, rest)
    setNotice('Version précédente du carnet rétablie.')
  }

  const checkKey = async () => {
    setError('')
    setNotice('')
    try {
      const list = await listGeminiModels(state.apiKey)
      setModels(list)
      if (list.includes(state.model)) setNotice('Clé valide, modèle disponible.')
      else setError(`Clé valide, mais le modèle « ${state.model} » n’est pas disponible avec elle.`)
    } catch (err) {
      setError(messageOf(err))
    }
  }

  const active = state.activeDate ? readSession(state.notebook, state.activeDate) : null
  const next = usableNext(state)
  const needsKey = !state.apiKey
  const needsNotebook = !state.notebook.trim()
  const ready = !needsKey && !needsNotebook
  const blocking = job === 'today' || waiting
  const upcoming = next?.section ?? (latestSection(state.notebook) === 'up' ? 'legs' : 'up')

  const keyField = (
    <label className="flex flex-col gap-1 text-sm font-semibold">
      Clé Google AI Studio
      <input
        type="password"
        autoComplete="off"
        value={state.apiKey}
        onChange={(e) => patch({ apiKey: sanitizeApiKey(e.target.value) })}
        className={FIELD}
      />
    </label>
  )

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col gap-4 px-4 pb-10 pt-5">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Ma séance</h1>
        <button
          type="button"
          aria-label="Réglages"
          aria-expanded={showSettings}
          onClick={() => setShowSettings((open) => !open)}
          className="tap flex h-11 w-11 items-center justify-center rounded-xl text-slate-500 dark:text-slate-400"
        >
          <Settings size={20} />
        </button>
      </header>

      {showSettings ? (
        <section className={`${CARD} flex flex-col gap-3`}>
          {needsKey ? null : keyField}
          <label className="flex flex-col gap-1 text-sm font-semibold">
            Modèle
            <input
              list="direct-models"
              value={state.model}
              onChange={(e) => patch({ model: e.target.value.trim() })}
              className={FIELD}
            />
            <datalist id="direct-models">
              {models.map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </label>
          <label className="flex flex-col gap-1 text-sm font-semibold">
            Réflexion
            <select
              value={state.thinking}
              onChange={(e) => patch({ thinking: e.target.value as ThinkingChoice })}
              className={FIELD}
            >
              <option value="high">Élevée</option>
              <option value="default">Réglage par défaut du modèle</option>
            </select>
          </label>
          <button type="button" className={SECONDARY} disabled={needsKey} onClick={() => void checkKey()}>
            Vérifier la clé
          </button>
          <button type="button" onClick={onOpenTracker} className={`min-h-11 underline ${MUTED}`}>
            Ouvrir l’ancien suivi détaillé
          </button>
        </section>
      ) : null}

      {error ? (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className={MUTED}>
          {notice}
        </p>
      ) : null}

      {needsKey ? (
        <section className={`${CARD} flex flex-col gap-3`}>
          {keyField}
          <p className={MUTED}>
            À coller une seule fois. Elle reste sur cet appareil et se crée sur{' '}
            <a className="underline" href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
              aistudio.google.com/apikey
            </a>
            .
          </p>
        </section>
      ) : null}

      {needsNotebook ? (
        <button type="button" className={needsKey ? SECONDARY : PRIMARY} onClick={() => fileRef.current?.click()}>
          <Upload size={18} aria-hidden="true" /> Importer mon carnet (.txt)
        </button>
      ) : null}

      {active ? (
        <section className={`${CARD} flex flex-col gap-3`}>
          <h2 className="text-lg font-bold">{active.heading.replace(/^📅\s*/, '').replace(/\s*\(Objectif\)/i, '')}</h2>
          <label htmlFor="direct-session" className={MUTED}>
            Remplace les objectifs par ce que tu as vraiment fait.
          </label>
          <textarea
            id="direct-session"
            value={active.body}
            onChange={(e) => patch({ notebook: writeSession(active, e.target.value) })}
            spellCheck={false}
            className={`${FIELD} h-[52dvh] resize-y leading-relaxed`}
          />
          {state.explanation ? (
            <details className={MUTED}>
              <summary className="min-h-8 cursor-pointer">Pourquoi ces charges</summary>
              <p className="mt-1 whitespace-pre-wrap">{state.explanation}</p>
            </details>
          ) : null}
          <button type="button" className={PRIMARY} onClick={finish}>
            <Check size={20} aria-hidden="true" /> Séance terminée
          </button>
        </section>
      ) : null}

      {ready && !active && !blocking ? (
        <button type="button" onClick={start} className={PRIMARY}>
          <Play size={20} aria-hidden="true" /> Commencer · {SECTION_NAME[upcoming]}
        </button>
      ) : null}

      {blocking ? (
        <section className={`${CARD} flex flex-col gap-3`}>
          <p className="flex items-center gap-2 font-semibold" role="status">
            <Loader2 size={18} className="animate-spin" aria-hidden="true" />
            {attempt > 1 ? `Google a eu un souci, essai ${attempt} sur 3…` : 'L’IA prépare ta séance…'}
          </p>
          <p className={MUTED}>{elapsed} s · compte 1 à 2 minutes. Garde cette page ouverte.</p>
          <button type="button" className={SECONDARY} onClick={stop}>
            Arrêter
          </button>
        </section>
      ) : null}

      {failure ? (
        <section
          role="alert"
          className="flex flex-col gap-3 rounded-2xl bg-red-50 p-4 text-sm text-red-800 dark:bg-red-950 dark:text-red-200"
        >
          <p>
            {failure.job === 'next' ? 'La prochaine séance n’est pas encore prête. ' : ''}
            {failure.message} Ton carnet est intact.
          </p>
          <button
            type="button"
            className={SECONDARY}
            onClick={() => (failure.job === 'next' ? void work('next') : start())}
          >
            <RotateCcw size={16} aria-hidden="true" /> Réessayer
          </button>
        </section>
      ) : null}

      {ready && !blocking && !failure ? (
        next ? (
          <details className={CARD}>
            <summary className="cursor-pointer text-sm font-semibold">
              Prochaine séance prête : {SECTION_NAME[next.section]}
            </summary>
            <pre className="mt-3 whitespace-pre-wrap font-sans text-sm leading-relaxed">
              {next.text.split('\n').slice(1).join('\n').trim()}
            </pre>
          </details>
        ) : job === 'next' ? (
          <p className={`flex items-center gap-2 ${MUTED}`}>
            <Loader2 size={16} className="shrink-0 animate-spin" aria-hidden="true" />
            {attempt > 1
              ? `Prochaine séance : essai ${attempt} sur 3…`
              : 'La prochaine séance se prépare. Garde la page ouverte 1 à 2 minutes.'}
          </p>
        ) : null
      ) : null}

      <details className={CARD} open={needsNotebook}>
        <summary className="cursor-pointer font-bold">Mon carnet complet</summary>
        <div className="mt-3 flex flex-col gap-2">
          <textarea
            aria-label="Texte du carnet"
            value={state.notebook}
            readOnly={blocking}
            onChange={(e) => patch({ notebook: e.target.value })}
            spellCheck={false}
            placeholder="Ou colle son contenu ici."
            className={`${FIELD} h-[50dvh] resize-y leading-relaxed`}
          />
          <div className="grid grid-cols-2 gap-2">
            <button type="button" className={SECONDARY} disabled={needsNotebook} onClick={() => void copyNotebook()}>
              <Copy size={16} aria-hidden="true" /> Copier
            </button>
            <button type="button" className={SECONDARY} disabled={needsNotebook} onClick={download}>
              <Download size={16} aria-hidden="true" /> Télécharger
            </button>
            <button type="button" className={SECONDARY} disabled={blocking} onClick={() => fileRef.current?.click()}>
              <Upload size={16} aria-hidden="true" /> Importer
            </button>
            <button
              type="button"
              className={SECONDARY}
              disabled={blocking || state.backups.length === 0}
              onClick={undo}
            >
              <Undo2 size={16} aria-hidden="true" /> Version d’avant
            </button>
          </div>
        </div>
      </details>
      <input
        ref={fileRef}
        type="file"
        accept=".txt,text/plain"
        aria-label="Fichier du carnet"
        hidden
        onChange={(e) => void importFile(e)}
      />
    </main>
  )
}
