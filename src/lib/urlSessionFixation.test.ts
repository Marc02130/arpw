import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { storageObjectKey } from './documentStore'
import { validateGrokApiKeyInput } from './validateAuth'

/**
 * Spec for session adoption from the address bar.
 *
 * These tests fail while the browser client treats an implicit access token in
 * the URL as a login. They pass once that token is ignored unless this browser
 * started the login (PKCE verifier already stored locally).
 */

const APP_ORIGIN = 'http://127.0.0.1:5173'
const SUPABASE_URL = 'http://127.0.0.1:54321'
const ANON_KEY = 'placeholder-anon-key'
const STORAGE_KEY = 'arpw-auth'

const ATTACKER_USER_ID = '22222222-2222-4222-8222-222222222222'
const VICTIM_USER_ID = '11111111-1111-4111-8111-111111111111'
const REFERENCE_FILE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EXAMPLE_FILE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const ATTACKER_ACCESS_TOKEN = 'placeholder-attacker-access-token'
const ATTACKER_REFRESH_TOKEN = 'placeholder-attacker-refresh-token'
const VICTIM_ACCESS_TOKEN = 'placeholder-victim-access-token'
const VICTIM_REFRESH_TOKEN = 'placeholder-victim-refresh-token'
const PLACEHOLDER_GROK_KEY = 'xai-placeholder'

type AuthUser = {
  id: string
  aud: string
  role: string
  email: string
  email_confirmed_at: string
  created_at: string
  updated_at: string
  app_metadata: { provider: string }
  user_metadata: { full_name: string }
  factors: []
}

type RecordedCall = {
  url: string
  authorization: string | null
}

const attackerUser: AuthUser = {
  id: ATTACKER_USER_ID,
  aud: 'authenticated',
  role: 'authenticated',
  email: 'attacker@example.test',
  email_confirmed_at: '2026-01-01T00:00:00.000Z',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  app_metadata: { provider: 'email' },
  user_metadata: { full_name: 'Attacker Display' },
  factors: [],
}

const victimUser: AuthUser = {
  ...attackerUser,
  id: VICTIM_USER_ID,
  email: 'visitor@example.test',
  user_metadata: { full_name: 'Visitor Person' },
}

const usersByAccessToken = new Map<string, AuthUser>([
  [ATTACKER_ACCESS_TOKEN, attackerUser],
  [VICTIM_ACCESS_TOKEN, victimUser],
])

const memoryStore = new Map<string, string>()

const memoryLocalStorage: Storage = {
  get length() {
    return memoryStore.size
  },
  clear() {
    memoryStore.clear()
  },
  getItem(key: string) {
    return memoryStore.has(key) ? memoryStore.get(key)! : null
  },
  key(index: number) {
    return [...memoryStore.keys()][index] ?? null
  },
  removeItem(key: string) {
    memoryStore.delete(key)
  },
  setItem(key: string, value: string) {
    memoryStore.set(key, String(value))
  },
}

let currentHref = `${APP_ORIGIN}/`
const location = {
  get href() {
    return currentHref
  },
  set href(value: string) {
    currentHref = value
  },
  get origin() {
    return new URL(currentHref).origin
  },
  get pathname() {
    return new URL(currentHref).pathname
  },
  get search() {
    return new URL(currentHref).search
  },
  get hash() {
    return new URL(currentHref).hash
  },
  set hash(value: string) {
    const url = new URL(currentHref)
    url.hash = value
    currentHref = url.href
  },
  assign(next: string) {
    currentHref = next
  },
  replace(next: string) {
    currentHref = next
  },
}

const recorded: RecordedCall[] = []

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const installBrowser = (href: string) => {
  currentHref = href
  memoryStore.clear()
  recorded.length = 0
  const browserWindow = {
    location,
    document: { visibilityState: 'visible' },
    history: {
      state: null,
      replaceState() {},
      pushState() {},
    },
    addEventListener() {},
    removeEventListener() {},
    localStorage: memoryLocalStorage,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }
  Object.assign(globalThis, {
    window: browserWindow,
    document: browserWindow.document,
    localStorage: memoryLocalStorage,
  })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    const headerSource = init?.headers ?? (input instanceof Request ? input.headers : undefined)
    const authorization = new Headers(headerSource).get('authorization')
    recorded.push({ url, authorization })
    const path = new URL(url).pathname
    if (path.endsWith('/auth/v1/user')) {
      const token = authorization?.replace(/^Bearer\s+/i, '') ?? ''
      const user = usersByAccessToken.get(token)
      if (!user) {
        return jsonResponse(401, { error: 'invalid_token', message: 'invalid token' })
      }
      return jsonResponse(200, user)
    }
    if (path.includes('/object/')) {
      return jsonResponse(200, { Id: 'placeholder-object', Key: path })
    }
    if (path.endsWith('/rpc/set_grok_api_key')) {
      return jsonResponse(200, { set: true, last4: 'der' })
    }
    if (path.endsWith('/rpc/clear_grok_api_key')) {
      return jsonResponse(200, { set: false, last4: null })
    }
    if (path.endsWith('/references') || path.endsWith('/examples')) {
      return jsonResponse(201, [])
    }
    if (path.includes('/functions/v1/')) {
      return jsonResponse(200, { success: true })
    }
    return jsonResponse(404, { message: 'unhandled test request' })
  }) as typeof fetch
}

const seedVisitorSession = () => {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600
  memoryLocalStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      access_token: VICTIM_ACCESS_TOKEN,
      refresh_token: VICTIM_REFRESH_TOKEN,
      expires_in: 3600,
      expires_at: expiresAt,
      token_type: 'bearer',
      user: victimUser,
    })
  )
}

const tokenQuery = (extra: Record<string, string> = {}) => {
  const params = new URLSearchParams({
    access_token: ATTACKER_ACCESS_TOKEN,
    refresh_token: ATTACKER_REFRESH_TOKEN,
    expires_in: '3600',
    token_type: 'bearer',
    ...extra,
  })
  return params.toString()
}

const loadAppClient = async (): Promise<SupabaseClient> => {
  vi.resetModules()
  vi.stubEnv('VITE_SUPABASE_URL', SUPABASE_URL)
  vi.stubEnv('VITE_SUPABASE_ANON_KEY', ANON_KEY)
  const { supabase } = await import('../supabaseClient')
  await supabase.auth.getSession()
  return supabase
}

const bearerToken = (authorization: string | null) =>
  authorization?.replace(/^Bearer\s+/i, '') ?? null

const followVisitorActions = async (client: SupabaseClient) => {
  const {
    data: { session },
  } = await client.auth.getSession()
  const {
    data: { user },
  } = await client.auth.getUser()

  const storageKeys: string[] = []
  if (user) {
    const referenceKey = storageObjectKey(user.id, REFERENCE_FILE_ID)
    const exampleKey = storageObjectKey(user.id, EXAMPLE_FILE_ID)
    storageKeys.push(referenceKey, exampleKey)
    const referenceUpload = await client.storage
      .from('references')
      .upload(referenceKey, new Blob(['paper']), { upsert: false })
    const exampleUpload = await client.storage
      .from('examples')
      .upload(exampleKey, new Blob(['example']), { upsert: false })
    expect(referenceUpload.error).toBeNull()
    expect(exampleUpload.error).toBeNull()

    const referenceInsert = await client.from('references').insert({
      file_id: REFERENCE_FILE_ID,
      user_id: user.id,
      document_type: 'reference',
      file_name: 'paper.txt',
      file_size: 5,
    })
    expect(referenceInsert.error).toBeNull()

    const processor = await client.functions.invoke('upload_processor', {
      body: {
        fileId: REFERENCE_FILE_ID,
        fileName: 'paper.txt',
        fileSize: 5,
        documentType: 'reference',
      },
    })
    expect(processor.error).toBeNull()

    expect(validateGrokApiKeyInput(PLACEHOLDER_GROK_KEY)).toBeUndefined()
    const saveKey = await client.rpc('set_grok_api_key', { api_key: PLACEHOLDER_GROK_KEY })
    const clearKey = await client.rpc('clear_grok_api_key')
    expect(saveKey.error).toBeNull()
    expect(clearKey.error).toBeNull()
  }

  return {
    sessionUserId: session?.user?.id ?? null,
    actionUserId: user?.id ?? null,
    storedAccessToken: bearerToken(
      memoryLocalStorage.getItem(STORAGE_KEY)
        ? `Bearer ${JSON.parse(memoryLocalStorage.getItem(STORAGE_KEY) as string).access_token}`
        : null
    ),
    storageKeys,
    authorizations: recorded
      .map((call) => bearerToken(call.authorization))
      .filter((token): token is string => Boolean(token && token !== ANON_KEY)),
  }
}

const expectVisitorNotOnAttackerAccount = (outcome: Awaited<ReturnType<typeof followVisitorActions>>) => {
  expect(outcome.sessionUserId).not.toBe(ATTACKER_USER_ID)
  expect(outcome.actionUserId).not.toBe(ATTACKER_USER_ID)
  expect(outcome.storedAccessToken).not.toBe(ATTACKER_ACCESS_TOKEN)
  expect(outcome.authorizations).not.toContain(ATTACKER_ACCESS_TOKEN)
  for (const key of outcome.storageKeys) {
    expect(key.startsWith(`${ATTACKER_USER_ID}/`)).toBe(false)
  }
}

describe('URL session acceptance', () => {
  afterEach(async () => {
    const client = await import('../supabaseClient').catch(() => null)
    await client?.supabase.auth.stopAutoRefresh()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('should not replace an existing session with access tokens from the URL fragment', async () => {
    installBrowser(`${APP_ORIGIN}/#${tokenQuery()}`)
    seedVisitorSession()
    const client = await loadAppClient()
    const outcome = await followVisitorActions(client)
    expectVisitorNotOnAttackerAccount(outcome)
  })

  it('should not sign a signed-out visitor into the account named by the URL fragment', async () => {
    installBrowser(`${APP_ORIGIN}/dashboard#${tokenQuery()}`)
    const client = await loadAppClient()
    const outcome = await followVisitorActions(client)
    expectVisitorNotOnAttackerAccount(outcome)
  })

  it('should not accept the same access tokens from the query string', async () => {
    installBrowser(`${APP_ORIGIN}/login?${tokenQuery()}`)
    seedVisitorSession()
    const client = await loadAppClient()
    const outcome = await followVisitorActions(client)
    expectVisitorNotOnAttackerAccount(outcome)
  })

  it('should not accept URL tokens when the fragment is a recovery redirect', async () => {
    installBrowser(`${APP_ORIGIN}/reset-password#${tokenQuery({ type: 'recovery' })}`)
    seedVisitorSession()
    const client = await loadAppClient()
    const outcome = await followVisitorActions(client)
    expectVisitorNotOnAttackerAccount(outcome)
  })

  it('should not accept URL tokens when the fragment is an email confirmation redirect', async () => {
    installBrowser(`${APP_ORIGIN}/login#${tokenQuery({ type: 'signup' })}`)
    seedVisitorSession()
    const client = await loadAppClient()
    const outcome = await followVisitorActions(client)
    expectVisitorNotOnAttackerAccount(outcome)
  })
})
