import { NotSignedInError } from '@/api/client'

import { type Account, loadAccountWithCredentials } from './account'
import { OAuthError, refreshTokens } from './oauth'
import { validateHost } from './regions'
import {
    readSavedSession,
    type SavedAccount,
    type SessionIdentity,
    type SessionTokens,
    saveInactiveTokens,
} from './tokens'

interface VerifiedSession {
    account: Account
    identity: SessionIdentity
    tokens: SessionTokens
}

export async function loadSavedAccount(saved: SavedAccount): Promise<VerifiedSession> {
    const session = await readSavedSession(saved)
    if (!session || !validateHost(session.identity.host).ok) {
        throw new OAuthError('session_expired')
    }
    const { identity, tokens } = session
    const { host, clientId } = identity
    const verify = async (candidate: SessionTokens): Promise<VerifiedSession> => {
        const account = await loadAccountWithCredentials(host, candidate.accessToken)
        if (account.user.uuid !== identity.userUuid) throw new OAuthError('session_expired')
        return { account, identity, tokens: candidate }
    }
    if (tokens.expiresAt === null || tokens.expiresAt > Date.now()) {
        try {
            return await verify(tokens)
        } catch (error) {
            if (!(error instanceof NotSignedInError)) throw error
        }
    }
    if (!clientId || !tokens.refreshToken) throw new OAuthError('session_expired')
    const rotated = await refreshTokens({
        host,
        clientId,
        refreshToken: tokens.refreshToken,
        grantedScopes: tokens.grantedScopes,
        requestedScopes: tokens.requestedScopes,
    })
    // The refresh token rotates even if account lookup or push cleanup subsequently fails.
    await saveInactiveTokens(saved, rotated, identity)
    return verify(rotated)
}
