import { fireEvent, render, screen, waitFor } from '@testing-library/react-native'

import { AccountSwitcher } from './AccountSwitcher'
import { useAuthStore } from './authStore'

const mockPush = jest.fn()
const mockReset = jest.fn()
const mockStack = {
    key: 'root',
    index: 1,
    routeNames: ['index', 'settings', 'sign-in'],
    routeKeySeq: 3,
    stale: false,
    routes: [
        { name: 'index', key: 'old-home' },
        { name: 'settings', key: 'old-settings' },
    ],
}

jest.mock('expo-router', () => ({
    useRouter: () => ({ push: mockPush }),
    useNavigation: () => ({ getState: () => mockStack, reset: mockReset }),
}))

const host = 'https://us.posthog.com'
const saved = { id: 'saved', host, email: 'personal@example.com', userUuid: 'personal', projectId: 3 }

beforeEach(() => {
    jest.clearAllMocks()
    useAuthStore.setState({
        host,
        user: { uuid: 'work', distinctId: 'work', name: 'Work', email: 'work@example.com' },
        savedAccounts: [saved],
        switchAccount: jest.fn().mockResolvedValue(undefined),
    })
})

test('opening Add account leaves the current account in place until login succeeds', () => {
    const closeMenu = jest.fn()
    render(<AccountSwitcher from="nav_menu" onClose={closeMenu} />)
    fireEvent.press(screen.getByLabelText('Switch account'))
    fireEvent.press(screen.getByText('Add account'))

    expect(closeMenu).toHaveBeenCalled()
    expect(mockPush).toHaveBeenCalledWith('/sign-in')
    expect(useAuthStore.getState().user?.uuid).toBe('work')
    expect(mockReset).not.toHaveBeenCalled()
})

test('a failed switch leaves Settings open and a successful retry replaces the old screen history', async () => {
    const switchAccount = jest.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(undefined)
    useAuthStore.setState({ switchAccount })
    render(<AccountSwitcher from="settings" />)
    fireEvent.press(screen.getByLabelText('Switch account'))
    fireEvent.press(screen.getByText(saved.email))
    expect(await screen.findByText('Offline')).toBeVisible()
    expect(mockReset).not.toHaveBeenCalled()

    fireEvent.press(screen.getByText(saved.email))
    await waitFor(() =>
        expect(mockReset).toHaveBeenCalledWith({
            ...mockStack,
            index: 0,
            routes: [{ name: 'index', key: expect.any(String) }],
        })
    )
    expect(switchAccount).toHaveBeenLastCalledWith(saved.id)
})

test('the sign-in picker only opens a saved account after an explicit choice', async () => {
    useAuthStore.setState({ user: null, status: 'signed_out', signedIn: false })
    render(<AccountSwitcher from="sign_in" />)
    fireEvent.press(screen.getByLabelText('Saved accounts'))
    expect(screen.queryByText('Add account')).toBeNull()
    expect(useAuthStore.getState().switchAccount).not.toHaveBeenCalled()
    fireEvent.press(screen.getByText(saved.email))
    await waitFor(() => expect(mockReset).toHaveBeenCalled())
    expect(useAuthStore.getState().switchAccount).toHaveBeenCalledWith(saved.id)
})
