import { useRouter } from 'expo-router'
import { type ReactElement, useState } from 'react'
import { ActivityIndicator, Alert, Text, View } from 'react-native'

import { track } from '@/lib/analytics'
import { toError } from '@/lib/errors'
import { useAsyncAction } from '@/lib/useAsyncAction'
import { ChevronDownIcon } from '@/ui/icons/ChevronDownIcon'
import { ChevronUpIcon } from '@/ui/icons/ChevronUpIcon'
import { CloseIcon } from '@/ui/icons/CloseIcon'
import { PersonIcon } from '@/ui/icons/PersonIcon'
import { PlusSquareIcon } from '@/ui/icons/PlusSquareIcon'
import { Pressable44 } from '@/ui/Pressable44'
import { createStyles, useColors } from '@/ui/theme'
import { iconSizes, radii, type } from '@/ui/tokens'

import { useAuthStore } from './authStore'
import type { SavedAccount } from './tokens'
import { useResetSessionNavigation } from './useAuthRedirect'

interface AccountSwitcherProps {
    from: 'settings' | 'nav_menu' | 'sign_in'
    onClose?: () => void
    disabled?: boolean
    onPendingChange?: (pending: boolean) => void
}

function AccountLabel({ email, host }: { email: string; host: string }): ReactElement {
    const styles = useStyles()
    return (
        <View style={styles.label}>
            <Text numberOfLines={1} ellipsizeMode="middle" style={styles.email}>
                {email}
            </Text>
            <Text numberOfLines={1} style={styles.host}>
                {host.replace(/^https?:\/\//, '')}
            </Text>
        </View>
    )
}

export function AccountSwitcher({
    from,
    onClose,
    disabled,
    onPendingChange,
}: AccountSwitcherProps): ReactElement | null {
    const router = useRouter()
    const resetNavigation = useResetSessionNavigation()
    const colors = useColors()
    const styles = useStyles()
    const user = useAuthStore((state) => state.user)
    const host = useAuthStore((state) => state.host)
    const accounts = useAuthStore((state) => state.savedAccounts)
    const [expanded, setExpanded] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const action = useAsyncAction(async (id: string, operation: 'switch' | 'remove') => {
        setError(null)
        onPendingChange?.(true)
        try {
            if (operation === 'remove') {
                await useAuthStore.getState().removeAccount(id)
                return
            }
            await useAuthStore.getState().switchAccount(id)
            onClose?.()
            resetNavigation('index')
        } catch (caught) {
            setError(toError(caught).message)
        } finally {
            onPendingChange?.(false)
        }
    })
    const confirmRemoval = (account: SavedAccount): void => {
        Alert.alert('Remove account?', `This signs ${account.email} out on this device.`, [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Remove', style: 'destructive', onPress: () => void action.run(account.id, 'remove') },
        ])
    }
    const signedOut = from === 'sign_in'
    const blocked = action.pending || disabled
    const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon
    if (signedOut && !accounts.length && !error) return null
    return (
        <View style={[styles.container, from === 'nav_menu' && styles.compact, signedOut && styles.outlined]}>
            <Pressable44
                accessibilityLabel={signedOut ? 'Saved accounts' : 'Switch account'}
                accessibilityValue={user && host ? { text: `${user.email}, ${host}` } : undefined}
                accessibilityState={{ expanded, busy: action.pending, disabled: blocked }}
                onPress={() => {
                    if (!expanded) track('mobile_account_picker_opened', { from })
                    setExpanded(!expanded)
                    setError(null)
                }}
                disabled={blocked}
                pressedBackground={colors.sunken}
                style={styles.row}
                testID="account-switcher"
            >
                <PersonIcon size={iconSizes.control} color={colors.secondary} />
                {!signedOut && user && host ? (
                    <AccountLabel email={user.email} host={host} />
                ) : (
                    <Text style={[styles.label, styles.email]}>{signedOut ? 'Saved accounts' : 'Switch account'}</Text>
                )}
                {action.pending ? (
                    <ActivityIndicator color={colors.secondary} />
                ) : (
                    <Chevron size={iconSizes.inline} color={colors.secondary} />
                )}
            </Pressable44>
            {expanded ? (
                <>
                    {accounts.map((account) => (
                        <View key={account.id} style={styles.option}>
                            <Pressable44
                                onPress={() => void action.run(account.id, 'switch')}
                                accessibilityLabel={`Switch to ${account.email}, ${account.host}`}
                                disabled={blocked}
                                pressedBackground={colors.sunken}
                                style={[styles.row, styles.label]}
                            >
                                <AccountLabel email={account.email} host={account.host} />
                            </Pressable44>
                            <Pressable44
                                onPress={() => confirmRemoval(account)}
                                accessibilityLabel={`Remove ${account.email}, ${account.host}`}
                                disabled={blocked}
                                hitSlop={0}
                                pressedBackground={colors.sunken}
                                style={styles.remove}
                            >
                                <CloseIcon color={colors.tertiary} size={iconSizes.small} />
                            </Pressable44>
                        </View>
                    ))}
                    {!signedOut ? (
                        <Pressable44
                            onPress={() => {
                                track('mobile_account_add_started', { from })
                                onClose?.()
                                router.push('/sign-in')
                            }}
                            disabled={blocked}
                            pressedBackground={colors.sunken}
                            style={[styles.row, styles.add]}
                            testID="add-account"
                        >
                            <PlusSquareIcon size={iconSizes.control} color={colors.secondary} />
                            <Text style={styles.email}>Add account</Text>
                        </Pressable44>
                    ) : null}
                    {error ? (
                        <Text style={styles.error} accessibilityRole="alert">
                            {error}
                        </Text>
                    ) : null}
                </>
            ) : null}
        </View>
    )
}

const useStyles = createStyles(({ colors }) => ({
    container: { paddingHorizontal: 16 },
    compact: { paddingHorizontal: 6 },
    outlined: { borderWidth: 1, borderColor: colors.border, borderRadius: radii.card, marginTop: 20 },
    row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48, paddingVertical: 10 },
    label: { flex: 1 },
    email: { ...type.bodyStrong, color: colors.ink },
    host: { ...type.meta, color: colors.secondary },
    option: { flexDirection: 'row', alignItems: 'center', borderTopWidth: 1, borderColor: colors.rowDivider },
    remove: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
    add: { borderTopWidth: 1, borderColor: colors.rowDivider },
    error: { ...type.bodySmall, color: colors.orange, marginBottom: 12 },
}))
