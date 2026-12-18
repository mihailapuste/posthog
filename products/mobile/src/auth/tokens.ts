import { randomUUID } from 'expo-crypto'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'

export interface SessionTokens {
    kind: 'oauth' | 'personal_api_key'
    accessToken: string
    refreshToken: string | null
    /** Epoch ms when the access token stops working, or null when it does not expire. */
    expiresAt: number | null
    /**
     * The scopes the server granted, from the token response. Null for a personal API key and for a session stored
     * before the app recorded them, where only a 403 tells which scope is missing.
     */
    grantedScopes: string[] | null
    /**
     * The scopes the sign-in asked for. A scope asked for but not granted is outside the OAuth application's ceiling,
     * so signing in again gets the same grant. Null for a personal API key and for a session stored before the app
     * recorded them.
     */
    requestedScopes: string[] | null
}

export interface SessionIdentity {
    readonly host: string
    readonly clientId: string | null
    readonly method: SessionTokens['kind']
    readonly userUuid: string
}

export interface SavedAccount {
    id: string
    host: string
    userUuid: string
    email: string
    projectId: number | null
}

interface SessionEnvelope {
    version: 1
    identity: SessionIdentity
    tokens: SessionTokens
    savedAccounts?: SavedAccount[]
}

let identity: SessionIdentity | null = null
let savedAccounts: SavedAccount[] = []

export function getSavedAccounts(): SavedAccount[] {
    return savedAccounts
}

export function getSessionIdentity(): SessionIdentity | null {
    return identity
}

function storedSession(tokens: SessionTokens, owner: SessionIdentity | null, accounts = savedAccounts): string {
    if (!owner || owner.method !== tokens.kind) {
        throw new Error('Session identity is required to persist credentials')
    }
    return JSON.stringify({ version: 1, identity: owner, tokens, savedAccounts: accounts } satisfies SessionEnvelope)
}

const STORAGE_KEY = 'posthog_mobile_session'
const savedKey = (id: string): string => `${STORAGE_KEY}_${id}`

let current: SessionTokens | null = null
let generation = 0
let storageQueue: Promise<void> = Promise.resolve()

/** `session`: a sign in, sign out or restore. `refresh`: the same session with rotated tokens. */
export type SessionTokensChange = 'session' | 'refresh'

const tokenListeners = new Set<(change: SessionTokensChange) => void>()

/**
 * Calls `listener` after the in-memory tokens change. Features that keep a copy of the session, such as the home screen
 * widget, subscribe here so auth does not import them.
 */
export function onSessionTokensChanged(listener: (change: SessionTokensChange) => void): () => void {
    tokenListeners.add(listener)
    return () => {
        tokenListeners.delete(listener)
    }
}

function publishTokens(change: SessionTokensChange): void {
    for (const listener of tokenListeners) {
        try {
            listener(change)
        } catch {
            // A listener failure must not fail the sign in, refresh or sign out that changed the tokens.
        }
    }
}

function serializeStorage<T>(work: () => Promise<T>): Promise<T> {
    const result = storageQueue.then(work, work)
    storageQueue = result.then(
        () => undefined,
        () => undefined
    )
    return result
}

export function getSessionTokens(): SessionTokens | null {
    return current
}

/**
 * Identifies the session that `getSessionTokens` belongs to. It changes on sign in, sign out and restore, but not when
 * a refresh rotates the tokens. Async work captures it before it awaits and compares after, so that a response from
 * an earlier session never reads, stores or sends the tokens of a later one.
 */
export function sessionGeneration(): number {
    return generation
}

/**
 * Changes the in-memory tokens only and starts a new session generation. Call `saveTokens` to keep them across
 * launches.
 */
export function setSessionTokens(tokens: SessionTokens | null, owner: SessionIdentity | null = null): void {
    identity = owner ? Object.freeze({ ...owner }) : null
    current = tokens
    generation += 1
    publishTokens('session')
}

// expo-secure-store has no web implementation. The web build is a dev and preview target, so it keeps tokens in
// localStorage in dev builds and in memory otherwise, where a reload signs out.
const webMemory = new Map<string, string>()

function webStorage(): Storage | null {
    if (!__DEV__ || typeof localStorage === 'undefined') {
        return null
    }
    return localStorage
}

async function readItem(key: string): Promise<string | null> {
    if (Platform.OS === 'web') {
        return webStorage()?.getItem(key) ?? webMemory.get(key) ?? null
    }
    return SecureStore.getItemAsync(key)
}

async function writeItem(key: string, value: string): Promise<void> {
    if (Platform.OS === 'web') {
        const storage = webStorage()
        if (storage) {
            storage.setItem(key, value)
        } else {
            webMemory.set(key, value)
        }
        return
    }
    await SecureStore.setItemAsync(key, value)
}

async function deleteItem(key: string): Promise<void> {
    if (Platform.OS === 'web') {
        webStorage()?.removeItem(key)
        webMemory.delete(key)
        return
    }
    await SecureStore.deleteItemAsync(key)
}

function scopesOf(value: unknown): string[] | null {
    return Array.isArray(value) && value.every((scope) => typeof scope === 'string') ? value : null
}

function toSessionTokens(value: unknown): SessionTokens | null {
    if (typeof value !== 'object' || value === null) {
        return null
    }
    const record = value as Record<string, unknown>
    const valid =
        (record.kind === 'oauth' || record.kind === 'personal_api_key') &&
        typeof record.accessToken === 'string' &&
        (record.refreshToken === null || typeof record.refreshToken === 'string') &&
        (record.expiresAt === null || typeof record.expiresAt === 'number')
    // Sessions stored before the app recorded scopes have no `grantedScopes` or `requestedScopes`, which read as unknown.
    return valid
        ? ({
              ...record,
              grantedScopes: scopesOf(record.grantedScopes),
              requestedScopes: scopesOf(record.requestedScopes),
          } as SessionTokens)
        : null
}

function parseEnvelope(raw: string | null): Partial<SessionEnvelope> | null {
    try {
        const parsed = raw ? JSON.parse(raw) : null
        return parsed?.version === 1 ? parsed : null
    } catch {
        return null
    }
}

function readCredentials(envelope: Partial<SessionEnvelope> | null): SessionEnvelope | null {
    const owner = envelope?.identity
    const tokens = toSessionTokens(envelope?.tokens)
    const validOwner =
        owner &&
        typeof owner.host === 'string' &&
        owner.host.length > 0 &&
        typeof owner.userUuid === 'string' &&
        owner.userUuid.length > 0 &&
        owner.method === tokens?.kind &&
        (owner.method === 'oauth'
            ? typeof owner.clientId === 'string' && owner.clientId.length > 0
            : owner.clientId === null)
    return validOwner && tokens ? { version: 1, identity: owner, tokens } : null
}

function isSavedAccount(value: SavedAccount): boolean {
    return (
        typeof value?.id === 'string' &&
        /^[a-zA-Z0-9-]+$/.test(value.id) &&
        typeof value.host === 'string' &&
        typeof value.userUuid === 'string' &&
        typeof value.email === 'string' &&
        (value.projectId === null || Number.isInteger(value.projectId))
    )
}

export async function loadTokens(): Promise<SessionTokens | null> {
    const envelope = parseEnvelope(await readItem(STORAGE_KEY).catch(() => null))
    const active = readCredentials(envelope)
    savedAccounts = Array.isArray(envelope?.savedAccounts) ? envelope.savedAccounts.filter(isSavedAccount) : []
    setSessionTokens(active?.tokens ?? null, active?.identity)
    return current
}

async function writeCurrent(accounts: SavedAccount[]): Promise<void> {
    if (current) {
        await writeItem(STORAGE_KEY, storedSession(current, identity, accounts))
    } else if (accounts.length) {
        await writeItem(STORAGE_KEY, JSON.stringify({ version: 1, savedAccounts: accounts }))
    } else {
        await deleteItem(STORAGE_KEY)
    }
}

export async function readSavedSession(account: SavedAccount): Promise<SessionEnvelope | null> {
    const session = readCredentials(parseEnvelope(await readItem(savedKey(account.id))))
    return session?.identity.host === account.host && session.identity.userUuid === account.userUuid ? session : null
}

export async function saveInactiveTokens(
    account: SavedAccount,
    tokens: SessionTokens,
    owner: SessionIdentity
): Promise<void> {
    await serializeStorage(async () => {
        if (savedAccounts.some((item) => item.id === account.id)) {
            await writeItem(savedKey(account.id), storedSession(tokens, owner, []))
        }
    })
}

export async function forgetSavedAccount(account: SavedAccount): Promise<void> {
    await serializeStorage(async () => {
        const remaining = savedAccounts.filter((item) => item.id !== account.id)
        if (remaining.length === savedAccounts.length) return
        await deleteItem(savedKey(account.id))
        await writeCurrent(remaining)
        savedAccounts = remaining
    })
}

/**
 * Keeps the generation, because a refresh saves its rotated tokens into the same session. A new session calls
 * `setSessionTokens` first.
 */
export async function saveTokens(tokens: SessionTokens, owner: SessionIdentity | null = identity): Promise<void> {
    await serializeStorage(async () => {
        await writeItem(STORAGE_KEY, storedSession(tokens, owner))
        current = tokens
        identity = owner ? Object.freeze({ ...owner }) : null
        publishTokens('refresh')
    })
}

/** Persists and publishes a new session in one storage turn, after its account has loaded. */
export async function commitSessionTokens(
    tokens: SessionTokens,
    owner: SessionIdentity,
    keepPrevious: Pick<SavedAccount, 'email' | 'projectId'> | null,
    canPublish: () => boolean,
    publish: () => void
): Promise<boolean> {
    return serializeStorage(async () => {
        if (!canPublish()) {
            return false
        }
        const selected = savedAccounts.find((item) => item.host === owner.host && item.userUuid === owner.userUuid)
        const next = savedAccounts.filter((item) => item !== selected)
        // Each token pair has its own SecureStore item. The active record commits the switch and its index together.
        let staged: SavedAccount | undefined
        if (keepPrevious && identity && current) {
            staged = { ...keepPrevious, id: randomUUID(), host: identity.host, userUuid: identity.userUuid }
            await writeItem(savedKey(staged.id), storedSession(current, identity, []))
            next.unshift(staged)
        }
        try {
            await writeItem(STORAGE_KEY, storedSession(tokens, owner, next))
            if (!canPublish()) {
                await writeCurrent(savedAccounts)
                return false
            }
            savedAccounts = next
        } finally {
            if (staged && savedAccounts !== next) await deleteItem(savedKey(staged.id))
        }
        setSessionTokens(tokens, owner)
        publish()
        if (selected) await deleteItem(savedKey(selected.id)).catch(() => undefined)
        return true
    })
}

/** A refresh queued behind a new sign-in must not overwrite the new session's stored token. */
export async function saveRefreshedTokens(tokens: SessionTokens, expectedGeneration: number): Promise<boolean> {
    return serializeStorage(async () => {
        if (generation !== expectedGeneration) {
            return false
        }
        await writeItem(STORAGE_KEY, storedSession(tokens, identity))
        if (generation !== expectedGeneration) {
            return false
        }
        current = tokens
        publishTokens('refresh')
        return true
    })
}

export async function clearTokens(): Promise<void> {
    current = null
    identity = null
    generation += 1
    publishTokens('session')
    await serializeStorage(async () => {
        try {
            await writeCurrent(savedAccounts)
        } catch {
            // A failed delete must not restore the signed-out session on the next launch.
            await writeItem(STORAGE_KEY, JSON.stringify({ version: 1, savedAccounts }))
        }
    })
}
