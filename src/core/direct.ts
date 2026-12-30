/**
 * Mode direct : reproduit le copier-coller manuel dans Google AI Studio.
 *
 * Le carnet part tel quel, au caractère près. De la réponse, seule la nouvelle séance
 * est reprise, puis insérée ici dans le carnet : l'IA ne peut donc rien y effacer.
 * La séance suivante est préparée à l'avance (Haut et Jambes alternent, elle ne dépend
 * donc pas des répétitions du jour).
 */
import { GeminiError, buildEndpointUrl, classifyHttpError, sanitizeApiKey } from './geminiClient'

export const DIRECT_MODEL = 'gemini-helium'

/* -------------------------------- Carnet ---------------------------------- */

const MARK = '📅'

export type Section = 'up' | 'legs'
export const SECTION_NAME: Record<Section, string> = { up: 'Haut du corps', legs: 'Jambes' }

export function todayFr(date = new Date()): string {
  const day = String(date.getDate()).padStart(2, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  return `${day}/${month}/${date.getFullYear()}`
}

export function tomorrowFr(date = new Date()): string {
  return todayFr(new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1))
}

function sectionOf(heading: string): Section | null {
  if (/jambes|legs/i.test(heading)) return 'legs'
  return /\bup\b|haut/i.test(heading) ? 'up' : null
}

/** Séances du carnet, dans l'ordre du texte (la plus récente en premier). */
function sessionBlocks(notebook: string): string[] {
  return notebook
    .split(MARK)
    .slice(1)
    .map((part) => `${MARK}${part}`.trim())
}

const headingOf = (block: string) => block.split('\n', 1)[0]

export function latestSection(notebook: string): Section | null {
  const [first] = sessionBlocks(notebook)
  return first ? sectionOf(headingOf(first)) : null
}

export function insertSession(notebook: string, session: string): string {
  const at = notebook.indexOf(MARK)
  if (at === -1) return `${notebook.trimEnd()}\n\n${session}\n`
  return `${notebook.slice(0, at)}${session}\n\n${notebook.slice(at)}`
}

interface SessionParts {
  heading: string
  body: string
  before: string
  after: string
}

/** Retrouve une séance par sa date pour l'afficher et la modifier sans toucher au reste. */
export function readSession(notebook: string, dateFr: string): SessionParts | null {
  let start = notebook.indexOf(MARK)
  while (start !== -1) {
    const next = notebook.indexOf(MARK, start + MARK.length)
    const end = next === -1 ? notebook.length : next
    const block = notebook.slice(start, end)
    const heading = headingOf(block)
    if (heading.includes(dateFr)) {
      return {
        heading,
        body: block
          .slice(heading.length)
          .replace(/^\n{1,2}/, '')
          .replace(/\n{1,2}$/, ''),
        before: notebook.slice(0, start),
        after: notebook.slice(end),
      }
    }
    start = next
  }
  return null
}

export function writeSession(parts: SessionParts, body: string, heading = parts.heading): string {
  return `${parts.before}${heading}\n\n${body}\n\n${parts.after}`
}

/** Retire « (Objectif) » : la séance compte désormais comme faite. */
export function finishSession(notebook: string, dateFr: string): string {
  const parts = readSession(notebook, dateFr)
  if (!parts) return notebook
  const clean = (text: string) => text.replace(/[ \t]*\(Objectif\)/gi, '')
  return writeSession(parts, clean(parts.body), clean(parts.heading))
}

/* ------------------------------- Stockage --------------------------------- */

const STORAGE_KEY = 'sport-direct:v2'
const PREVIOUS_STORAGE_KEY = 'sport-direct:v1'
const TRACKER_STORAGE_KEY = 'sport-ddp:v5'
const MAX_BACKUPS = 10

export type ThinkingChoice = 'high' | 'default'

export interface GeneratedSession {
  text: string
  explanation: string
  section: Section
}

export interface PlannedSession extends GeneratedSession {
  /** Date provisoire écrite par l'IA, remplacée le jour où la séance commence. */
  dateFr: string
  /** Dernière séance du même type au moment du calcul : si elle change, le plan est périmé. */
  basis: string
}

export interface DirectState {
  notebook: string
  apiKey: string
  model: string
  thinking: ThinkingChoice
  /** Versions précédentes du carnet, la plus récente en premier. */
  backups: string[]
  explanation: string
  /** Date de la séance en cours, vide entre deux séances. */
  activeDate: string
  next: PlannedSession | null
  /** Vrai dès la première séance : autorise la préparation automatique de la suivante. */
  started: boolean
}

function readJson(key: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function loadDirectState(): DirectState {
  const defaults: DirectState = {
    notebook: '',
    apiKey: '',
    model: DIRECT_MODEL,
    thinking: 'high',
    backups: [],
    explanation: '',
    activeDate: '',
    next: null,
    started: false,
  }
  const saved = readJson(STORAGE_KEY)
  if (saved) return { ...defaults, ...(saved as Partial<DirectState>) }

  const previous = readJson(PREVIOUS_STORAGE_KEY) as Partial<DirectState> | null
  const tracker = readJson(TRACKER_STORAGE_KEY) as { state?: { settings?: { apiKey?: unknown } } } | null
  const trackerKey = tracker?.state?.settings?.apiKey
  return {
    ...defaults,
    notebook: previous?.notebook ?? '',
    backups: previous?.backups ?? [],
    apiKey: previous?.apiKey || (typeof trackerKey === 'string' ? sanitizeApiKey(trackerKey) : ''),
  }
}

/** Renvoie faux si le navigateur refuse l'écriture (stockage plein ou bloqué). */
export function saveDirectState(state: DirectState): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    return true
  } catch {
    return false
  }
}

export function pushBackup(backups: readonly string[], notebook: string): string[] {
  if (!notebook.trim() || backups[0] === notebook) return [...backups]
  return [notebook, ...backups].slice(0, MAX_BACKUPS)
}

function basisFor(notebook: string, section: Section): string {
  return sessionBlocks(notebook).find((block) => sectionOf(headingOf(block)) === section) ?? ''
}

export function planNext(notebook: string, generated: GeneratedSession, dateFr: string): PlannedSession {
  return { ...generated, dateFr, basis: basisFor(notebook, generated.section) }
}

/** Le plan préparé vaut encore si l'alternance et la séance de référence n'ont pas changé. */
export function usableNext(state: Pick<DirectState, 'notebook' | 'next'>): PlannedSession | null {
  const { next, notebook } = state
  if (!next || latestSection(notebook) === next.section) return null
  return basisFor(notebook, next.section) === next.basis ? next : null
}

export function beginSession(
  state: DirectState,
  session: Pick<PlannedSession, 'text' | 'explanation' | 'dateFr'>,
  dateFr: string,
): DirectState {
  return {
    ...state,
    notebook: insertSession(state.notebook, session.text.split(session.dateFr).join(dateFr)),
    explanation: session.explanation,
    backups: pushBackup(state.backups, state.notebook),
    activeDate: dateFr,
    next: null,
    started: true,
  }
}

/* --------------------------- Lecture de la réponse ------------------------ */

/**
 * Cherche la séance datée dans le bloc de code. Une clôture ne compte que seule sur sa
 * ligne : le prompt du carnet contient lui-même « (avec ```) » au milieu d'une phrase.
 * Tant que la réponse n'est pas finie, la séance n'est complète qu'une fois la suivante entamée.
 */
export function findSession(reply: string, dateFr: string, finished: boolean): GeneratedSession | null {
  const text = reply.replace(/\r\n/g, '\n')
  const fence = /^[ \t]*`{3,}[\w-]*[ \t]*\n/m.exec(text)
  if (!fence) return null
  const blocks = sessionBlocks(text.slice(fence.index + fence[0].length))
  const index = blocks.findIndex((block) => headingOf(block).includes(dateFr))
  if (index === -1 || (!finished && index === blocks.length - 1)) return null

  const block = blocks[index].replace(/\n[ \t]*`{3,}[ \t]*(\n[\s\S]*)?$/, '').trimEnd()
  const section = sectionOf(headingOf(block))
  if (!section) return null
  // « - Exercice : • date (Objectif) : 60kg… » (sur une ou deux lignes) devient « - Exercice : 60kg… ».
  const bullet = new RegExp(`[ \\t]*:\\s*•\\s*${dateFr}\\s*(?:\\(Objectif\\))?\\s*:\\s*`, 'gi')
  return {
    section,
    text: block.replace(bullet, ' : '),
    explanation: text
      .slice(0, fence.index)
      .replace(/\*\*|`/g, '')
      .trim(),
  }
}

/** Raison pour laquelle une séance reçue est inutilisable, ou vide si elle est bonne. */
export function sessionProblem(notebook: string, session: GeneratedSession): string {
  if (latestSection(notebook) === session.section) return 'L’IA a proposé deux fois de suite le même type de séance.'
  const exercises = session.text.split('\n').filter((line) => /[x×]\s*\d/i.test(line))
  return exercises.length < 2 ? 'L’IA a renvoyé une séance incomplète.' : ''
}

/* -------------------------------- Requête --------------------------------- */

interface StreamChunk {
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] }
    finishReason?: string
  }[]
  promptFeedback?: { blockReason?: string }
  error?: { code?: number; message?: string; status?: string }
}

export interface DirectRequest {
  apiKey: string
  model: string
  thinking: ThinkingChoice
  notebook: string
  dateFr: string
  signal?: AbortSignal
  /** Appelé avant chaque nouvelle tentative, avec son numéro. */
  onRetry?: (attempt: number) => void
  retryDelaysMs?: readonly number[]
}

const ATTEMPT_TIMEOUT_MS = 300_000
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 60_000]
/** Une réponse reçue mais inutilisable a pu consommer du quota : 3 essais au plus. */
const MAX_COSTLY_RETRIES = 2
const RATE_LIMIT_WAIT_MS = 60_000
const MAX_RATE_LIMIT_WAIT_MS = 90_000

export function buildDirectBody(request: Pick<DirectRequest, 'thinking' | 'notebook' | 'dateFr'>) {
  return {
    // L'API ne connaît pas la date : elle est donnée à part pour laisser le carnet intact.
    systemInstruction: { parts: [{ text: `Date d'aujourd'hui : ${request.dateFr}.` }] },
    contents: [{ role: 'user', parts: [{ text: request.notebook }] }],
    generationConfig: {
      maxOutputTokens: 65536,
      ...(request.thinking === 'high' ? { thinkingConfig: { thinkingLevel: 'HIGH' } } : {}),
    },
  }
}

const cancelled = () => new GeminiError('cancelled', 'Génération arrêtée.')

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled())
      return
    }
    const cleanUp = () => {
      window.clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      document.removeEventListener('visibilitychange', resume)
    }
    const stop = () => {
      cleanUp()
      reject(cancelled())
    }
    // Téléphone verrouillé : la requête serait encore coupée, on attend le retour sur la page.
    const resume = () => {
      if (document.hidden) return
      cleanUp()
      resolve()
    }
    const timer = window.setTimeout(() => {
      document.addEventListener('visibilitychange', resume)
      resume()
    }, ms)
    signal?.addEventListener('abort', stop)
  })
}

/** Demande une séance, la vérifie et recommence si l'erreur est passagère. */
export async function generateSession(request: DirectRequest): Promise<GeneratedSession> {
  if (!sanitizeApiKey(request.apiKey)) {
    throw new GeminiError('missing_key', 'Colle d’abord ta clé Google AI Studio.')
  }
  const delays = request.retryDelaysMs ?? RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      const session = await requestOnce(request)
      const problem = sessionProblem(request.notebook, session)
      if (problem) throw new GeminiError('empty', problem)
      return session
    } catch (raw) {
      const err = raw instanceof GeminiError ? raw : new GeminiError('unknown', String(raw))
      const wait = retryDelay(err, delays[attempt], attempt)
      if (wait === null) throw friendlyError(err, attempt + 1)
      request.onRetry?.(attempt + 2)
      await pause(wait, request.signal)
    }
  }
}

function retryDelay(err: GeminiError, delay: number | undefined, attempt: number): number | null {
  if (delay === undefined) return null
  if (err.kind === 'overloaded' || err.kind === 'network') return delay
  if (attempt >= MAX_COSTLY_RETRIES) return null
  if (err.kind === 'rate_limited') {
    const wait = err.retryAfterMs ?? RATE_LIMIT_WAIT_MS
    return wait <= MAX_RATE_LIMIT_WAIT_MS ? wait : null
  }
  return err.kind === 'timeout' || err.kind === 'empty' ? delay : null
}

function friendlyError(err: GeminiError, attempts: number): GeminiError {
  const tries = attempts > 1 ? ` après ${attempts} essais` : ''
  const messages: Partial<Record<GeminiError['kind'], string>> = {
    overloaded: `Google est surchargé${tries}. Réessaie dans quelques minutes.`,
    timeout: `Google n’a pas répondu${tries}. Réessaie dans quelques minutes.`,
    network: `Connexion à Google impossible${tries}. Vérifie ta connexion internet.`,
    quota: 'Ton quota Google du jour est épuisé pour ce modèle. Réessaie demain.',
    rate_limited: 'Trop de demandes à la suite. Réessaie dans une minute.',
  }
  const message = messages[err.kind]
  return message ? new GeminiError(err.kind, message, { status: err.status, detail: err.detail }) : err
}

async function requestOnce(request: DirectRequest): Promise<GeneratedSession> {
  if (request.signal?.aborted) throw cancelled()
  const model = request.model.trim() || DIRECT_MODEL
  const url = `${buildEndpointUrl('ai_studio', model, '').replace(/:generateContent$/, ':streamGenerateContent')}?alt=sse`
  const controller = new AbortController()
  const stop = () => controller.abort()
  request.signal?.addEventListener('abort', stop)
  let timedOut = false
  const timer = window.setTimeout(() => {
    timedOut = true
    controller.abort()
  }, ATTEMPT_TIMEOUT_MS)

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': sanitizeApiKey(request.apiKey) },
      body: JSON.stringify(buildDirectBody(request)),
      signal: controller.signal,
    })
    if (!response.ok) {
      const raw = await response.text()
      let payload: unknown = raw
      try {
        payload = JSON.parse(raw)
      } catch {
        /* erreur non JSON : le texte brut suffit */
      }
      throw classifyHttpError(response.status, payload, model)
    }
    if (!response.body) throw new GeminiError('empty', 'Google a renvoyé une réponse vide.')
    return await readStream(response.body, model, request.dateFr)
  } catch (err) {
    if (err instanceof GeminiError) throw err
    if (request.signal?.aborted) throw cancelled()
    if (timedOut) throw new GeminiError('timeout', 'Google n’a pas répondu à temps.')
    throw new GeminiError('network', 'Connexion coupée.', { detail: err instanceof Error ? err.message : String(err) })
  } finally {
    window.clearTimeout(timer)
    request.signal?.removeEventListener('abort', stop)
    // Séance déjà complète : inutile d'attendre la recopie de tout l'historique.
    controller.abort()
  }
}

async function readStream(body: ReadableStream<Uint8Array>, model: string, dateFr: string): Promise<GeneratedSession> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let finishReason = ''

  const handleLine = (line: string) => {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') return
    const chunk = JSON.parse(data) as StreamChunk
    if (chunk.error) throw classifyHttpError(chunk.error.code ?? 500, chunk, model)
    if (chunk.promptFeedback?.blockReason) {
      throw new GeminiError('blocked', 'Réponse bloquée par les filtres de Google.', {
        detail: chunk.promptFeedback.blockReason,
      })
    }
    const candidate = chunk.candidates?.[0]
    for (const part of candidate?.content?.parts ?? []) {
      if (!part.thought && part.text) text += part.text
    }
    if (candidate?.finishReason) finishReason = candidate.finishReason
  }

  for (;;) {
    const { done, value } = await reader.read()
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = done ? '' : (lines.pop() ?? '')
    lines.forEach(handleLine)
    const session = findSession(text, dateFr, done && finishReason === 'STOP')
    if (session) return session
    if (done) break
  }
  throw new GeminiError(
    'empty',
    finishReason === 'STOP' ? 'L’IA n’a pas renvoyé de séance lisible.' : 'La réponse de Google a été coupée.',
    { detail: finishReason },
  )
}
