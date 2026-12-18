import { waitFor } from '@testing-library/react-native'
import * as SecureStore from 'expo-secure-store'
import { AppState, type AppStateStatus } from 'react-native'
import { apiJson, NotSignedInError, projectPath } from '@/api/client'
import { TransportError } from '@/api/transport'

import { addSessionEndTask, addSignOutTask, installAuthProvider, refreshAccessToken, useAuthStore } from './authStore'
import { authorize, OAuthError, refreshTokens } from './oauth'
import {
    getSavedAccounts,
    getSessionIdentity,
    getSessionTokens,
    loadTokens,
    readSavedSession,
    type SavedAccount,
    type SessionTokens,
    saveTokens,
    setSessionTokens,
} from './tokens'

jest.mock('@react-native-async-storage/async-storage', () =>
    require('@react-native-async-storage/async-storage/jest/async-storage-mock')
)
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }))
jest.mock('expo-crypto', () => ({ randomUUID: jest.requireActual('node:crypto').randomUUID }))
jest.mock('expo-auth-session', () => ({
    AuthRequest: jest.fn().mockImplementation(() => ({
        redirectUri: 'posthog://callback',
        codeVerifier: 'fake-verifier',
        promptAsync: async () => ({ type: 'success', params: { code: 'fake-code' } }),
    })),
    makeRedirectUri: () => 'posthog://callback',
}))
jest.mock('expo-secure-store', () => {
    const items = new Map<string, string>()
    return {
        getItemAsync: async (key: string) => items.get(key) ?? null,
        setItemAsync: async (key: string, value: string) => {
            items.set(key, value)
        },
        deleteItemAsync: async (key: string) => {
            items.delete(key)
        },
    }
})

const HOST = 'https://us.posthog.com'
const OLD_HOST = 'https://old-instance.example.com'
const NEW_HOST = 'https://new-instance.example.com'

function accountResponse(uuid: string, projectIds: number[] = []): Response {
    return json(200, {
        id: 7,
        uuid,
        distinct_id: uuid,
        email: `${uuid}@example.com`,
        first_name: '',
        last_name: '',
        team: projectIds.length ? { id: projectIds[0] } : null,
        organization: projectIds.length
            ? { id: uuid, name: uuid, teams: projectIds.map((id) => ({ id, name: `Project ${id}` })) }
            : null,
        organizations: [],
    })
}

function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function authorization(init: RequestInit | undefined): string | undefined {
    return (init?.headers as Record<string, string> | undefined)?.Authorization
}

describe('token refresh through the API client', () => {
    const fetchMock = jest.fn<Promise<Response>, [string, RequestInit | undefined]>()

    beforeEach(async () => {
        globalThis.fetch = fetchMock as unknown as typeof fetch
        fetchMock.mockReset()
        installAuthProvider()
        await SecureStore.deleteItemAsync('posthog_mobile_session')
        await loadTokens()
        useAuthStore.setState({
            status: 'signed_in',
            signedIn: true,
            host: HOST,
            clientId: 'test-client',
            method: 'oauth',
            user: { uuid: 'example-user', distinctId: 'example-user', name: 'Work', email: 'work@example.com' },
            savedAccounts: [],
            projectId: 2,
            signedOutReason: null,
        })
        await saveTokens(
            {
                kind: 'oauth',
                accessToken: 'old-access',
                refreshToken: 'old-refresh',
                expiresAt: Date.now() + 60_000,
                grantedScopes: ['user:read', 'dashboard:read'],
                requestedScopes: ['user:read', 'dashboard:read', 'insight:read'],
            },
            { host: HOST, clientId: 'test-client', method: 'oauth', userUuid: 'example-user' }
        )
    })

    function savedWorkAccount(): SavedAccount {
        const [account] = useAuthStore.getState().savedAccounts
        if (!account) throw new Error('Expected a saved work account')
        return account
    }

    async function addPersonal(host = HOST): Promise<string> {
        fetchMock.mockResolvedValueOnce(
            json(200, { access_token: 'personal', refresh_token: 'personal-refresh', expires_in: 604800 })
        )
        fetchMock.mockResolvedValueOnce(accountResponse('personal', [3]))
        await useAuthStore.getState().signIn(host, 'personal-client', 'add')
        return savedWorkAccount().id
    }

    test('a new login requests a private browser session after sign-out', async () => {
        const { AuthRequest } = jest.requireMock('expo-auth-session') as { AuthRequest: jest.Mock }
        const promptAsync = jest.fn().mockResolvedValue({ type: 'cancel' })
        AuthRequest.mockImplementationOnce(() => ({ promptAsync }))
        fetchMock.mockResolvedValueOnce(json(200, {}))
        await useAuthStore.getState().signOut()
        await expect(useAuthStore.getState().signIn(HOST, 'test-client')).rejects.toMatchObject({ kind: 'cancelled' })
        expect(promptAsync).toHaveBeenCalledWith(
            { authorizationEndpoint: `${HOST}/oauth/authorize` },
            { preferEphemeralSession: true }
        )
        expect(getSessionTokens()).toBeNull()
    })

    test('adding an account preserves the previous login and switching back restores its project', async () => {
        const work = await addPersonal()
        expect(useAuthStore.getState()).toMatchObject({
            user: { uuid: 'personal' },
            projectId: 3,
            recentProjectIds: [3],
            savedAccounts: [{ id: work, email: 'work@example.com', host: HOST, projectId: 2 }],
        })
        expect(await loadTokens()).toMatchObject({ accessToken: 'personal' })
        expect(getSavedAccounts()).toEqual(useAuthStore.getState().savedAccounts)
        fetchMock.mockResolvedValueOnce(accountResponse('example-user', [1, 2]))
        await useAuthStore.getState().switchAccount(work)
        expect(authorization(fetchMock.mock.calls[2]?.[1])).toBe('Bearer old-access')
        expect(useAuthStore.getState()).toMatchObject({
            user: { uuid: 'example-user' },
            projectId: 2,
            recentProjectIds: [2],
            savedAccounts: [{ email: 'personal@example.com', projectId: 3 }],
        })
        expect(await loadTokens()).toMatchObject({ accessToken: 'old-access', refreshToken: 'old-refresh' })
        expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    test('a failed switch keeps the active session and saves a rotated token for retry at the original host', async () => {
        const work = await addPersonal(NEW_HOST)
        fetchMock.mockResolvedValueOnce(json(401, {}))
        fetchMock.mockResolvedValueOnce(
            json(200, { access_token: 'rotated', refresh_token: 'rotated-refresh', expires_in: 3600 })
        )
        fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'))
        await expect(useAuthStore.getState().switchAccount(work)).rejects.toBeInstanceOf(TransportError)
        expect(useAuthStore.getState()).toMatchObject({ host: NEW_HOST, user: { uuid: 'personal' } })
        expect(getSessionTokens()?.accessToken).toBe('personal')
        expect(fetchMock.mock.calls[3]?.[0]).toBe(`${HOST}/oauth/token`)
        expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toMatchObject({
            refresh_token: 'old-refresh',
            client_id: 'test-client',
        })
        fetchMock.mockResolvedValueOnce(accountResponse('example-user'))
        await useAuthStore.getState().switchAccount(work)
        expect(authorization(fetchMock.mock.calls[5]?.[1])).toBe('Bearer rotated')
        expect(getSessionTokens()?.refreshToken).toBe('rotated-refresh')
    })

    test('a foreground refresh in progress when adding another login is saved with the first account', async () => {
        let finish: (response: Response) => void = () => undefined
        fetchMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve
                })
        )
        const refresh = refreshAccessToken()
        const adding = addPersonal()
        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
        finish(json(200, { access_token: 'rotated', refresh_token: 'rotated-refresh', expires_in: 3600 }))
        await Promise.all([refresh, adding])
        expect((await readSavedSession(savedWorkAccount()))?.tokens.refreshToken).toBe('rotated-refresh')
        expect(getSessionTokens()?.accessToken).toBe('personal')
    })

    test.each(['expired', 'wrong identity'])(
        'a saved login with %s is removed without ending the current session',
        async (reason) => {
            const work = await addPersonal()
            if (reason === 'expired') {
                fetchMock
                    .mockResolvedValueOnce(json(401, {}))
                    .mockResolvedValueOnce(json(400, { error: 'invalid_grant' }))
            } else {
                fetchMock.mockResolvedValueOnce(accountResponse('different-user'))
            }
            await expect(useAuthStore.getState().switchAccount(work)).rejects.toThrow('Log in again')
            expect(useAuthStore.getState()).toMatchObject({ savedAccounts: [], user: { uuid: 'personal' } })
            expect(getSessionTokens()?.accessToken).toBe('personal')
        }
    )

    test('adding the current login again does not replace it or make a duplicate', async () => {
        fetchMock
            .mockResolvedValueOnce(json(200, { access_token: 'duplicate' }))
            .mockResolvedValueOnce(accountResponse('example-user'))
        await expect(useAuthStore.getState().signIn(HOST, 'test-client', 'add')).rejects.toThrow('current account')
        expect(getSavedAccounts()).toEqual([])
        expect(getSessionTokens()?.accessToken).toBe('old-access')
    })

    test('signing out removes only the active account and never opens a saved one automatically', async () => {
        const work = await addPersonal()
        fetchMock.mockResolvedValueOnce(json(200, {}))
        await useAuthStore.getState().signOut()
        expect(await loadTokens()).toBeNull()
        expect(getSavedAccounts()).toMatchObject([{ id: work }])
        expect(useAuthStore.getState()).toMatchObject({ signedIn: false, user: null })
        fetchMock.mockResolvedValueOnce(accountResponse('example-user'))
        await useAuthStore.getState().switchAccount(work)
        expect(useAuthStore.getState()).toMatchObject({
            signedIn: true,
            user: { uuid: 'example-user' },
            savedAccounts: [],
        })
    })

    test('logging in again as a saved user retires the older grant without duplicating the login', async () => {
        await addPersonal()
        fetchMock.mockResolvedValueOnce(json(200, { access_token: 'new-work', refresh_token: 'new-work-refresh' }))
        fetchMock.mockResolvedValueOnce(accountResponse('example-user', [1, 2]))
        fetchMock.mockResolvedValueOnce(json(200, {}))
        await useAuthStore.getState().signIn(HOST, 'test-client', 'add')
        expect(getSessionTokens()?.refreshToken).toBe('new-work-refresh')
        expect(useAuthStore.getState()).toMatchObject({
            user: { uuid: 'example-user' },
            projectId: 2,
            savedAccounts: [{ userUuid: 'personal' }],
        })
        expect(String(fetchMock.mock.calls[4]?.[1]?.body)).toContain('token=old-refresh')
    })

    test('a failed keychain delete is overwritten so restarting cannot restore a signed-out account', async () => {
        const remove = jest.spyOn(SecureStore, 'deleteItemAsync').mockRejectedValueOnce(new Error('Delete failed'))
        fetchMock.mockResolvedValueOnce(json(200, {}))
        try {
            await useAuthStore.getState().signOut()
            expect(await loadTokens()).toBeNull()
            expect(getSavedAccounts()).toEqual([])
        } finally {
            remove.mockRestore()
        }
    })

    test('removing a saved account revokes only that login and clears its stored credentials', async () => {
        const work = await addPersonal(NEW_HOST)
        const saved = savedWorkAccount()
        fetchMock.mockResolvedValueOnce(json(200, {}))
        await useAuthStore.getState().removeAccount(work)
        expect(fetchMock.mock.calls[2]?.[0]).toBe(`${HOST}/oauth/revoke`)
        expect(String(fetchMock.mock.calls[2]?.[1]?.body)).toContain('token=old-refresh')
        expect(await readSavedSession(saved)).toBeNull()
        expect(await loadTokens()).toMatchObject({ accessToken: 'personal' })
        expect(getSavedAccounts()).toEqual([])
    })

    test('concurrent 401s share one refresh, store the rotated pair and retry with the new token', async () => {
        const tokenBodies: unknown[] = []
        fetchMock.mockImplementation(async (url, init) => {
            if (url === `${HOST}/oauth/token`) {
                tokenBodies.push(JSON.parse(String(init?.body)))
                // Answer on a later task, so both 401 handlers are already waiting on this refresh.
                await new Promise((resolve) => setTimeout(resolve, 0))
                return json(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 604800 })
            }
            return authorization(init) === 'Bearer new-access' ? json(200, { url }) : json(401, { detail: 'expired' })
        })

        const results = await Promise.all([
            apiJson<{ url: string }>('/api/users/@me/'),
            apiJson<{ url: string }>(projectPath('signals/reports/')),
        ])

        expect(results).toEqual([{ url: `${HOST}/api/users/@me/` }, { url: `${HOST}/api/projects/2/signals/reports/` }])
        expect(tokenBodies).toEqual([
            { grant_type: 'refresh_token', refresh_token: 'old-refresh', client_id: 'test-client' },
        ])
        setSessionTokens(null)
        expect(await loadTokens()).toMatchObject({
            accessToken: 'new-access',
            refreshToken: 'new-refresh',
            grantedScopes: ['user:read', 'dashboard:read'],
            requestedScopes: ['user:read', 'dashboard:read', 'insight:read'],
        })
        expect(useAuthStore.getState().status).toBe('signed_in')
    })

    test.each([
        {
            name: 'a rejected refresh token signs the user out',
            token: async (): Promise<Response> => json(400, { error: 'invalid_grant' }),
            error: NotSignedInError,
            status: 'signed_out',
            reason: 'expired',
            accessToken: undefined,
        },
        {
            name: 'a network failure keeps the session for a later retry',
            token: async (): Promise<Response> => {
                throw new TypeError('Network request failed')
            },
            error: TransportError,
            status: 'signed_in',
            reason: null,
            accessToken: 'old-access',
        },
        {
            name: 'a dropped refresh response body keeps the session for a later retry',
            token: async (): Promise<Response> =>
                Object.assign(json(200, {}), {
                    json: async () => {
                        throw new TypeError('Network request failed')
                    },
                }),
            error: TransportError,
            status: 'signed_in',
            reason: null,
            accessToken: 'old-access',
        },
    ])('$name', async ({ token, error, status, reason, accessToken }) => {
        fetchMock.mockImplementation(async (url) => (url === `${HOST}/oauth/token` ? token() : json(401, {})))

        await expect(apiJson('/api/users/@me/')).rejects.toBeInstanceOf(error)

        expect(useAuthStore.getState()).toMatchObject({ status, signedOutReason: reason })
        expect(getSessionTokens()?.accessToken).toBe(accessToken)
    })

    test.each([
        { name: 'a foreground refreshes a token that ends within a day, once', expiresIn: 60_000, refreshes: 1 },
        { name: 'a foreground leaves a token with more than a day left', expiresIn: 2 * 86_400_000, refreshes: 0 },
    ])('$name', async ({ expiresIn, refreshes }) => {
        const tokenRequests: string[] = []
        fetchMock.mockImplementation(async (url) => {
            if (url !== `${HOST}/oauth/token`) {
                return json(404, {})
            }
            tokenRequests.push(url)
            return json(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 604800 })
        })
        await saveTokens({ ...(getSessionTokens() as SessionTokens), expiresAt: Date.now() + expiresIn })
        let onAppState: ((state: AppStateStatus) => void) | undefined
        const subscribe = jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
            onAppState = listener
            return { remove: () => undefined }
        })
        try {
            installAuthProvider()

            onAppState?.('background')
            onAppState?.('active')
            onAppState?.('active')

            expect(tokenRequests).toHaveLength(refreshes)
            await waitFor(() =>
                expect(getSessionTokens()?.accessToken).toBe(refreshes > 0 ? 'new-access' : 'old-access')
            )
        } finally {
            subscribe.mockRestore()
        }
    })

    test.each([
        { operation: 'sign-in', status: 200 },
        { operation: 'sign-in', status: 400 },
        { operation: 'sign-in', status: 500 },
        { operation: 'refresh', status: 200 },
        { operation: 'refresh', status: 400 },
    ])('$operation bounds a stalled $status body with the original deadline', async ({ operation, status }) => {
        jest.useFakeTimers()
        try {
            let signal: AbortSignal | null | undefined
            const readBody = jest.fn(() => new Promise<never>(() => undefined))
            fetchMock.mockImplementationOnce(async (_url, init) => {
                signal = init?.signal
                await new Promise((resolve) => setTimeout(resolve, 5_000))
                return Object.assign(json(status, {}), { json: readBody })
            })
            const request = (): Promise<unknown> =>
                operation === 'sign-in'
                    ? authorize({ host: HOST, clientId: 'test-client' })
                    : refreshTokens({ host: HOST, clientId: 'test-client', refreshToken: 'example-refresh' })
            const failure = expect(request()).rejects.toMatchObject({ name: 'OAuthError', kind: 'network' })
            await jest.advanceTimersByTimeAsync(5_000)
            expect(readBody).toHaveBeenCalledTimes(1)
            await jest.advanceTimersByTimeAsync(14_999)
            expect(signal?.aborted).toBe(false)
            await jest.advanceTimersByTimeAsync(1)
            await failure
            expect(signal?.aborted).toBe(true)

            fetchMock.mockResolvedValueOnce(json(200, { access_token: 'recovered-access' }))
            await expect(request()).resolves.toMatchObject({ accessToken: 'recovered-access' })
            expect(jest.getTimerCount()).toBe(0)
        } finally {
            jest.useRealTimers()
        }
    })

    test.each([new TypeError('Network request failed'), new SyntaxError('Invalid JSON')])(
        'OAuth callers distinguish transport failures from invalid JSON: %p',
        async (failure) => {
            fetchMock.mockResolvedValue(
                Object.assign(json(200, {}), {
                    json: async () => {
                        throw failure
                    },
                })
            )
            const response = refreshTokens({ host: HOST, clientId: 'test-client', refreshToken: 'example-refresh' })
            if (failure instanceof SyntaxError) {
                await expect(response).rejects.toBe(failure)
            } else {
                await expect(response).rejects.toBeInstanceOf(OAuthError)
                await expect(response).rejects.toMatchObject({ kind: 'network' })
            }
        }
    )

    test.each([
        { name: 'API response', held: `${OLD_HOST}/api/users/@me/`, answer: (): Response => json(401, {}) },
        {
            name: 'token refresh',
            held: `${OLD_HOST}/oauth/token`,
            answer: (): Response =>
                json(200, { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 }),
        },
    ])('an old host $name held across signing in elsewhere never gets the new session', async ({ held, answer }) => {
        const sent: { url: string; credentials: string }[] = []
        let release: (response: Response) => void = () => undefined
        let reached: () => void = () => undefined
        const heldReached = new Promise<void>((resolve) => {
            reached = resolve
        })
        let holding = true
        fetchMock.mockImplementation(async (url, init) => {
            sent.push({ url, credentials: `${authorization(init)} ${String(init?.body)}` })
            if (url === held && holding) {
                holding = false
                reached()
                return new Promise<Response>((resolve) => {
                    release = resolve
                })
            }
            if (url === `${OLD_HOST}/api/users/@me/`) {
                return json(401, {})
            }
            if (url === `${OLD_HOST}/oauth/revoke`) {
                return json(200, {})
            }
            if (url === `${HOST}/oauth/token`) {
                return json(200, { access_token: 'next-access', refresh_token: 'next-refresh', expires_in: 3600 })
            }
            if (url === `${HOST}/api/users/@me/` && authorization(init) === 'Bearer next-access') {
                return json(200, {
                    id: 7,
                    uuid: 'next-user',
                    distinct_id: 'next-user',
                    email: 'next-user@example.com',
                    first_name: '',
                    last_name: '',
                    team: null,
                    organization: null,
                    organizations: [],
                })
            }
            throw new Error(`Unexpected request to ${url}`)
        })
        useAuthStore.setState({ host: OLD_HOST, clientId: 'old-client', method: 'oauth' })

        const reload = useAuthStore.getState().reloadAccount()
        await heldReached
        await useAuthStore.getState().signOut()
        await useAuthStore.getState().signIn(HOST, 'next-client')
        release(answer())
        await reload

        expect(
            sent.filter(({ url, credentials }) => url.startsWith(OLD_HOST) && credentials.includes('next-'))
        ).toEqual([])
        expect(await apiJson('/api/users/@me/')).toMatchObject({ uuid: 'next-user' })
        expect(useAuthStore.getState()).toMatchObject({
            status: 'signed_in',
            host: HOST,
            user: { uuid: 'next-user' },
            accountError: null,
        })
        expect(getSessionTokens()).toMatchObject({ accessToken: 'next-access', refreshToken: 'next-refresh' })
    })

    test('a candidate host and token stay separate until its account is loaded', async () => {
        let releaseMe: (response: Response) => void = () => undefined
        let reachedMe: () => void = () => undefined
        const meStarted = new Promise<void>((resolve) => {
            reachedMe = resolve
        })
        fetchMock.mockImplementation(async (url) => {
            if (url === `${NEW_HOST}/oauth/token`) {
                return json(200, { access_token: 'candidate', refresh_token: 'candidate-refresh', expires_in: 3600 })
            }
            if (url === `${NEW_HOST}/api/users/@me/`) {
                reachedMe()
                return new Promise<Response>((resolve) => {
                    releaseMe = resolve
                })
            }
            if (url === `${HOST}/oauth/revoke`) {
                return json(200, {})
            }
            throw new Error(`Unexpected request to ${url}`)
        })

        const signingIn = useAuthStore.getState().signIn(NEW_HOST, 'candidate-client')
        await meStarted
        expect(useAuthStore.getState().host).toBe(HOST)
        expect(getSessionTokens()?.accessToken).toBe('old-access')
        releaseMe(accountResponse('candidate-user'))
        await signingIn
        expect(useAuthStore.getState()).toMatchObject({ host: NEW_HOST, user: { uuid: 'candidate-user' } })
        expect(getSessionTokens()?.accessToken).toBe('candidate')
    })

    test('a failed candidate or canceled sign-in leaves the active host and credentials intact', async () => {
        const { AuthRequest } = jest.requireMock('expo-auth-session') as { AuthRequest: jest.Mock }
        AuthRequest.mockImplementationOnce(() => ({
            promptAsync: async () => ({ type: 'cancel' }),
        }))
        await expect(useAuthStore.getState().signIn(NEW_HOST, 'candidate-client')).rejects.toBeInstanceOf(OAuthError)

        fetchMock.mockImplementation(async (url) => {
            if (url === `${NEW_HOST}/api/users/@me/`) {
                return json(403, { detail: 'Account unavailable' })
            }
            throw new Error(`Unexpected request to ${url}`)
        })
        await expect(useAuthStore.getState().signInWithPersonalApiKey(NEW_HOST, 'candidate-key')).rejects.toThrow()
        expect(useAuthStore.getState().host).toBe(HOST)
        expect(getSessionTokens()?.accessToken).toBe('old-access')
    })

    test.each([undefined, 'local'] as const)(
        'a failed cleanup permits a retry or local sign-out (%s)',
        async (mode) => {
            const cleanup = jest.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(undefined)
            const removeCleanup = addSignOutTask(cleanup)
            fetchMock.mockResolvedValue(json(200, {}))
            try {
                await expect(useAuthStore.getState().signOut()).rejects.toThrow('Offline')
                expect(useAuthStore.getState()).toMatchObject({ status: 'signed_in', host: HOST })
                expect(getSessionTokens()?.accessToken).toBe('old-access')
                await useAuthStore.getState().signOut(mode)
                expect(cleanup).toHaveBeenCalledTimes(mode === 'local' ? 1 : 2)
                expect(useAuthStore.getState()).toMatchObject({ status: 'signed_out', user: null, projectId: null })
                expect(await loadTokens()).toBeNull()
            } finally {
                removeCleanup()
            }
        }
    )

    test('a failed account switch commit reopens the old session cleanup', async () => {
        const recover = jest.fn()
        const cleanup = jest.fn().mockResolvedValue(recover)
        const removeCleanup = addSignOutTask(cleanup)
        fetchMock.mockImplementation(async (url) => {
            if (url === `${NEW_HOST}/api/users/@me/`) {
                return accountResponse('candidate-user')
            }
            return json(200, {})
        })
        const storeWrite = jest
            .spyOn(SecureStore, 'setItemAsync')
            .mockRejectedValueOnce(new Error('Storage unavailable'))
        try {
            await expect(useAuthStore.getState().signInWithPersonalApiKey(NEW_HOST, 'candidate-key')).rejects.toThrow(
                'Storage unavailable'
            )
            expect(cleanup).toHaveBeenCalledTimes(1)
            expect(recover).toHaveBeenCalledTimes(1)
            expect(useAuthStore.getState().host).toBe(HOST)
            expect(getSessionTokens()?.accessToken).toBe('old-access')
        } finally {
            storeWrite.mockRestore()
            removeCleanup()
        }
    })

    test('a later concurrent sign-in wins without publishing the first candidate', async () => {
        let releaseFirst: (response: Response) => void = () => undefined
        let firstStarted: () => void = () => undefined
        const started = new Promise<void>((resolve) => {
            firstStarted = resolve
        })
        fetchMock.mockImplementation(async (url, init) => {
            if (url === `${NEW_HOST}/api/users/@me/`) {
                if (authorization(init) === 'Bearer first-key') {
                    firstStarted()
                    return new Promise<Response>((resolve) => {
                        releaseFirst = resolve
                    })
                }
                return accountResponse('second-user')
            }
            throw new Error(`Unexpected request to ${url}`)
        })
        const first = useAuthStore.getState().signInWithPersonalApiKey(NEW_HOST, 'first-key')
        await started
        await useAuthStore.getState().signInWithPersonalApiKey(NEW_HOST, 'second-key')
        releaseFirst(accountResponse('first-user'))
        await expect(first).rejects.toBeInstanceOf(OAuthError)
        expect(useAuthStore.getState().user?.uuid).toBe('second-user')
        expect(getSessionTokens()?.accessToken).toBe('second-key')
    })

    test('account switch finishes old session cleanup before publishing the new account', async () => {
        let finishCleanup: () => void = () => undefined
        let cleanupStarted: () => void = () => undefined
        const started = new Promise<void>((resolve) => {
            cleanupStarted = resolve
        })
        const removeCleanup = addSessionEndTask(
            () =>
                new Promise<void>((resolve) => {
                    cleanupStarted()
                    finishCleanup = resolve
                })
        )
        fetchMock.mockImplementation(async (url) => {
            if (url === `${NEW_HOST}/api/users/@me/`) {
                return accountResponse('candidate-user')
            }
            return json(200, {})
        })
        try {
            const signingIn = useAuthStore.getState().signInWithPersonalApiKey(NEW_HOST, 'candidate-key')
            await started
            expect(useAuthStore.getState().host).toBe(HOST)
            expect(getSessionTokens()?.accessToken).toBe('old-access')
            finishCleanup()
            await signingIn
            expect(useAuthStore.getState().host).toBe(NEW_HOST)
        } finally {
            removeCleanup()
        }
    })

    test('a candidate canceled during SecureStore write never replaces the later sign-in', async () => {
        fetchMock.mockImplementation(async (url, init) => {
            if (url === `${NEW_HOST}/api/users/@me/`) {
                return accountResponse(authorization(init) === 'Bearer first-key' ? 'first-user' : 'second-user')
            }
            throw new Error(`Unexpected request to ${url}`)
        })
        const originalWrite = SecureStore.setItemAsync
        let finishWrite: () => void = () => undefined
        let writeStarted: () => void = () => undefined
        const started = new Promise<void>((resolve) => {
            writeStarted = resolve
        })
        const storeWrite = jest.spyOn(SecureStore, 'setItemAsync').mockImplementationOnce(
            (key, value) =>
                new Promise<void>((resolve) => {
                    writeStarted()
                    finishWrite = () => void originalWrite(key, value).then(resolve)
                })
        )
        try {
            const first = useAuthStore.getState().signInWithPersonalApiKey(NEW_HOST, 'first-key')
            await started
            const second = useAuthStore.getState().signInWithPersonalApiKey(NEW_HOST, 'second-key')
            finishWrite()
            await expect(first).rejects.toBeInstanceOf(OAuthError)
            await second
            expect(useAuthStore.getState().user?.uuid).toBe('second-user')
            setSessionTokens(null)
            expect((await loadTokens())?.accessToken).toBe('second-key')
            expect(getSessionIdentity()).toMatchObject({
                host: NEW_HOST,
                userUuid: 'second-user',
                method: 'personal_api_key',
            })
        } finally {
            storeWrite.mockRestore()
        }
    })

    test('two sign-out requests share one cleanup and leave one signed-out session', async () => {
        let finishCleanup: () => void = () => undefined
        let cleanupStarted: () => void = () => undefined
        const started = new Promise<void>((resolve) => {
            cleanupStarted = resolve
        })
        const cleanup = jest.fn().mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    cleanupStarted()
                    finishCleanup = resolve
                })
        )
        const removeCleanup = addSignOutTask(cleanup)
        fetchMock.mockResolvedValue(json(200, {}))
        try {
            const first = useAuthStore.getState().signOut()
            const second = useAuthStore.getState().signOut()
            await started
            expect(cleanup).toHaveBeenCalledTimes(1)
            finishCleanup()
            await Promise.all([first, second])
            expect(cleanup).toHaveBeenCalledTimes(1)
            expect(useAuthStore.getState().status).toBe('signed_out')
        } finally {
            removeCleanup()
        }
    })
})
