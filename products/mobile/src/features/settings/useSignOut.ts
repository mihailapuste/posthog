import { useRouter } from 'expo-router'
import { useState } from 'react'

import { useAuthStore } from '@/auth/authStore'
import { useResetSessionNavigation } from '@/auth/useAuthRedirect'
import { useDemoMode } from '@/demo/demoMode'
import { track } from '@/lib/analytics'
import { toError } from '@/lib/errors'
import { type AsyncAction, useAsyncAction } from '@/lib/useAsyncAction'

/** For a demo session without an account, which has nothing to sign out of. */
export function useExitDemo(): () => void {
    const router = useRouter()
    const setDemo = useDemoMode((state) => state.setEnabled)
    return () => {
        track('mobile_demo_ended', { from: 'sign_out' })
        setDemo(false)
        router.replace('/sign-in')
    }
}

// Demo mode stays on until the session ends, so no screen loads live data in between.
export function useSignOutAction(): AsyncAction<[mode?: 'local']> & { error: Error | null; clearError: () => void } {
    const resetNavigation = useResetSessionNavigation()
    const [error, setError] = useState<Error | null>(null)
    const signOut = useAuthStore((state) => state.signOut)
    const setDemo = useDemoMode((state) => state.setEnabled)
    const action = useAsyncAction(async (mode?: 'local') => {
        setError(null)
        try {
            await signOut(mode)
            if (useDemoMode.getState().enabled) {
                track('mobile_demo_ended', { from: 'sign_out' })
            }
            setDemo(false)
            resetNavigation('sign-in')
        } catch (caught) {
            setError(toError(caught))
        }
    })
    return { ...action, error, clearError: () => setError(null) }
}
