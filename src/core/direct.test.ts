import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  beginSession,
  buildDirectBody,
  findSession,
  finishSession,
  generateSession,
  insertSession,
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
} from './direct'

const DATE = '30/12/2026'
const LEGS_OLD = '📅 Séance Jambes — 26/12/2026\n\n  - Leg press : 100kg x 11'
const NOTEBOOK = [
  'Génère un UNIQUE BLOC DE CODE MARKDOWN (avec ```) contenant tout le carnet.',
  '',
  '📅 Séance Up — 28/12/2026',
  '',
  '  - Tirage vertical : 55kg x 12',
  '',
  LEGS_OLD,
].join('\n')
const LINES = '  - Leg press : 100kg x 12 (+1)\n  - Leg curl : 55kg x 11 (+1)'
const SESSION = `📅 Séance Jambes — ${DATE} (Objectif)\n\n${LINES}`
const REPLY = `Je **monte** la presse.\n\n\`\`\`text\n${insertSession(NOTEBOOK, SESSION)}\n\`\`\``

function sse(chunks: unknown[], cut = 7): Response {
  const bytes = new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join(''))
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Découpe arbitraire : les accents et les lignes tombent à cheval sur deux morceaux.
      for (let i = 0; i < bytes.length; i += cut) controller.enqueue(bytes.slice(i, i + cut))
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

const chunk = (text: string, finishReason?: string) => ({
  candidates: [{ content: { parts: [{ text }] }, finishReason }],
})
const httpError = (code: number, message: string) =>
  new Response(JSON.stringify({ error: { code, message } }), { status: code })

const request = {
  apiKey: 'AIzaTest',
  model: 'gemini-helium',
  thinking: 'high' as const,
  notebook: NOTEBOOK,
  dateFr: DATE,
  retryDelaysMs: [0, 0],
}

function stubFetch(...responses: (() => Response)[]) {
  const fetchMock = vi.fn()
  responses.forEach((make) => fetchMock.mockImplementationOnce(async () => make()))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

beforeEach(() => localStorage.clear())
afterEach(() => vi.unstubAllGlobals())

describe('envoi', () => {
  it('envoie le carnet au caractère près, sans JSON imposé', () => {
    const body = buildDirectBody(request)
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: NOTEBOOK }] }])
    expect(body.generationConfig).not.toHaveProperty('responseMimeType')
    expect(body.systemInstruction.parts[0].text).toContain(DATE)
  })

  it('rend la séance sans attendre la recopie de l’historique', async () => {
    const cut = REPLY.indexOf('📅 Séance Up') + 4
    const fetchMock = stubFetch(() => sse([chunk(REPLY.slice(0, 40)), chunk(REPLY.slice(40, cut))]))
    const session = await generateSession(request)
    expect(session).toEqual({ text: SESSION, section: 'legs', explanation: 'Je monte la presse.' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toContain('/gemini-helium:streamGenerateContent?alt=sse')
  })

  it('recommence après une surcharge ou une réponse coupée', async () => {
    const onRetry = vi.fn()
    const fetchMock = stubFetch(
      () => httpError(503, 'overloaded'),
      () => sse([chunk(REPLY.slice(0, 60), 'MAX_TOKENS')]),
      () => sse([chunk(REPLY, 'STOP')]),
    )
    expect((await generateSession({ ...request, onRetry })).text).toBe(SESSION)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(onRetry.mock.calls).toEqual([[2], [3]])
  })

  it('insiste jusqu’à 6 fois sur une surcharge, 3 fois sur une réponse inutilisable', async () => {
    const patient = { ...request, retryDelaysMs: [0, 0, 0, 0, 0] }
    const busy = () => httpError(503, 'overloaded')
    const overloaded = stubFetch(busy, busy, busy, busy, busy, () => sse([chunk(REPLY, 'STOP')]))
    expect((await generateSession(patient)).text).toBe(SESSION)
    expect(overloaded).toHaveBeenCalledTimes(6)
    const useless = stubFetch(...[1, 2, 3, 4].map(() => () => sse([chunk('Désolé.', 'STOP')])))
    await expect(generateSession(patient)).rejects.toMatchObject({ kind: 'empty' })
    expect(useless).toHaveBeenCalledTimes(3)
  })

  it('refuse une séance du même type que la dernière', async () => {
    const wrong = REPLY.replace('📅 Séance Jambes — 30', '📅 Séance Up — 30')
    stubFetch(...[1, 2, 3].map(() => () => sse([chunk(wrong, 'STOP')])))
    await expect(generateSession(request)).rejects.toThrow(/même type/)
  })

  it('n’insiste pas quand le quota du jour est épuisé ou la clé refusée', async () => {
    const quota = stubFetch(() => httpError(429, 'GenerateRequestsPerDay'))
    await expect(generateSession(request)).rejects.toMatchObject({ kind: 'quota' })
    expect(quota).toHaveBeenCalledTimes(1)
    const key = stubFetch(() => httpError(400, 'API key not valid'))
    await expect(generateSession(request)).rejects.toMatchObject({ kind: 'key_invalid' })
    expect(key).toHaveBeenCalledTimes(1)
  })
})

describe('séance', () => {
  it('attend la fin de la séance et remet le format compact', () => {
    expect(findSession('Désolé.', DATE, true)).toBeNull()
    expect(findSession(`\`\`\`\n${SESSION}`, DATE, false)).toBeNull()
    for (const gap of ['\n    ', ' ']) {
      const long = SESSION.replace(/ : /g, ` :${gap}• ${DATE} (Objectif) : `)
      expect(findSession(`\`\`\`\n${long}\n\`\`\`\nBonne séance`, DATE, true)?.text).toBe(SESSION)
    }
  })

  it('modifie puis termine la séance sans toucher au reste', () => {
    const notebook = insertSession(NOTEBOOK, SESSION)
    const parts = readSession(notebook, DATE)!
    expect(parts.body).toBe(LINES)
    expect(writeSession(parts, parts.body)).toBe(notebook)
    const typed = writeSession(parts, `${LINES}\n`)
    expect(readSession(typed, DATE)!.body).toBe(`${LINES}\n`)
    const done = finishSession(notebook, DATE)
    expect(done).toBe(notebook.replace(' (Objectif)', ''))
    expect(latestSection(done)).toBe('legs')
  })

  it('date la séance préparée du jour où elle commence', () => {
    const next = planNext(NOTEBOOK, { text: SESSION, explanation: '', section: 'legs' }, DATE)
    const state = { ...loadDirectState(), notebook: NOTEBOOK, next }
    expect(usableNext(state)).toBe(next)
    const begun = beginSession(state, next, '02/01/2027')
    expect(readSession(begun.notebook, '02/01/2027')!.body).toBe(LINES)
    expect(begun.notebook).not.toContain(DATE)
    expect(begun.backups[0]).toBe(NOTEBOOK)
  })

  it('jette la séance préparée si sa référence ou l’alternance change', () => {
    const next = planNext(NOTEBOOK, { text: SESSION, explanation: '', section: 'legs' }, DATE)
    expect(usableNext({ next, notebook: NOTEBOOK.replace('55kg x 12', '55kg x 9') })).toBe(next)
    expect(usableNext({ next, notebook: NOTEBOOK.replace('100kg x 11', '100kg x 9') })).toBeNull()
    expect(usableNext({ next, notebook: LEGS_OLD })).toBeNull()
  })
})

describe('stockage', () => {
  it('reprend la clé de l’ancien suivi et le carnet de la version précédente', () => {
    localStorage.setItem('sport-ddp:v5', JSON.stringify({ state: { settings: { apiKey: 'AIzaOld' } } }))
    localStorage.setItem('sport-direct:v1', JSON.stringify({ notebook: NOTEBOOK, model: 'gemini-3.8-flash' }))
    const state = loadDirectState()
    expect(state).toMatchObject({ apiKey: 'AIzaOld', notebook: NOTEBOOK, model: 'gemini-helium' })
    saveDirectState({ ...state, notebook: 'modifié' })
    expect(loadDirectState().notebook).toBe('modifié')
  })

  it('garde au plus 10 sauvegardes, sans doublon', () => {
    let backups: string[] = []
    for (let i = 0; i < 12; i += 1) backups = pushBackup(backups, `v${i}`)
    expect(backups).toHaveLength(10)
    expect(pushBackup(backups, 'v11')).toEqual(backups)
  })

  it('formate les dates', () => {
    expect(todayFr(new Date(2026, 0, 5))).toBe('05/01/2026')
    expect(tomorrowFr(new Date(2026, 11, 31))).toBe('01/01/2027')
  })
})
