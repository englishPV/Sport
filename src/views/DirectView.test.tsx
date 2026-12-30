import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Root from '../Root'
import { insertSession, latestSection, loadDirectState, saveDirectState, todayFr } from '../core/direct'

const OLD = [
  'Mes règles (avec ```) ici.',
  '',
  '📅 Séance Up — 02/01/2020',
  '',
  '  - Tirage vertical : 55kg x 12',
  '',
  '📅 Séance Jambes — 01/01/2020',
  '',
  '  - Leg press : 100kg x 11',
].join('\n')

/** Faux Google : répond à chaque carnet reçu par la séance opposée à la dernière. */
function stubGoogle() {
  const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const notebook: string = body.contents[0].parts[0].text
    const date = /\d{2}\/\d{2}\/\d{4}/.exec(body.systemInstruction.parts[0].text)![0]
    const session =
      latestSection(notebook) === 'up'
        ? `📅 Séance Jambes — ${date} (Objectif)\n\n  - Leg press : 100kg x 12 (+1)\n  - Leg curl : 55kg x 11`
        : `📅 Séance Up — ${date} (Objectif)\n\n  - Tirage vertical : 60kg x 9\n  - Curl : 10kg x 12`
    const text = `Explications.\n\n\`\`\`\n${insertSession(notebook, session)}\n\`\`\``
    const data = { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }
    return new Response(`data: ${JSON.stringify(data)}\n\n`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const click = (name: RegExp) => userEvent.click(screen.getByRole('button', { name }))
const sessionField = () => screen.findByLabelText<HTMLTextAreaElement>(/Remplace les objectifs/)

beforeEach(() => {
  localStorage.clear()
  saveDirectState({ ...loadDirectState(), apiKey: 'AIzaTest', notebook: OLD })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('envoie 2 requêtes la première fois, puis 1 par séance sans attente', async () => {
  const fetchMock = stubGoogle()
  render(<Root />)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(fetchMock).not.toHaveBeenCalled()

  await click(/Commencer · Jambes/)
  const field = await sessionField()
  expect(field.value).toContain('Leg press : 100kg x 12')
  await screen.findByText(/Prochaine séance prête : Haut du corps/)
  expect(fetchMock).toHaveBeenCalledTimes(2)

  fireEvent.change(field, { target: { value: '  - Leg press : 100kg x 10 (fatigué)' } })
  await click(/Séance terminée/)
  const saved = loadDirectState().notebook
  expect(saved).toContain(`📅 Séance Jambes — ${todayFr()}\n\n  - Leg press : 100kg x 10 (fatigué)`)
  expect(saved.endsWith(OLD.slice(OLD.indexOf('📅')))).toBe(true)

  // La séance suivante s'affiche au clic, avant toute réponse de Google.
  fetchMock.mockImplementationOnce(() => new Promise(() => undefined))
  await click(/Commencer · Haut du corps/)
  expect((await sessionField()).value).toContain('Tirage vertical : 60kg x 9')
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it('reprend à l’ouverture une préparation interrompue', async () => {
  saveDirectState({ ...loadDirectState(), started: true })
  const fetchMock = stubGoogle()
  render(<Root />)
  await screen.findByText(/Prochaine séance prête : Jambes/)
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it('garde le carnet intact et propose de réessayer après une erreur', async () => {
  const fetchMock = stubGoogle()
  fetchMock.mockImplementationOnce(
    async () => new Response(JSON.stringify({ error: { code: 429, message: 'per day' } }), { status: 429 }),
  )
  render(<Root />)
  await click(/Commencer/)
  await screen.findByText(/quota Google du jour est épuisé/)
  expect(loadDirectState().notebook).toBe(OLD)

  await click(/Réessayer/)
  await sessionField()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
})

it('guide le premier lancement', async () => {
  localStorage.clear()
  render(<Root />)
  expect(screen.queryByRole('button', { name: /Commencer/ })).toBeNull()
  fireEvent.change(screen.getByLabelText('Clé Google AI Studio'), { target: { value: 'AIzaTest' } })
  const file = new File([OLD.replace(/\n/g, '\r\n')], 'prompt.txt', { type: 'text/plain' })
  // jsdom ne fournit pas File.text(), présent dans tous les navigateurs actuels.
  Object.defineProperty(file, 'text', { value: async () => OLD.replace(/\n/g, '\r\n') })
  fireEvent.change(screen.getByLabelText('Fichier du carnet'), { target: { files: [file] } })
  await screen.findByRole('button', { name: /Commencer · Jambes/ })
  expect(loadDirectState().notebook).toBe(OLD)
})
