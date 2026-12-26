import { createContext, useContext, useState, useEffect, ReactNode } from 'react'
import api, { authService, backupService } from '../services/api'
import { seedLeanModuleDefaults } from '../utils/modulePrefs'

interface User {
  id: number
  username: string
  email: string
}

interface AuthContextType {
  user: User | null
  isLoading: boolean
  needsSetup: boolean
  // Set right after setup so the UI can show the one-time recovery code once,
  // before entering the app. Cleared by acknowledgeRecovery().
  pendingRecoveryCode: string | null
  acknowledgeRecovery: () => void
  login: (username: string, password: string) => Promise<void>
  register: (username: string, email: string, password: string) => Promise<void>
  // First-run alternative to register: install an encrypted backup bundle from
  // another device, then log in with the credentials that unlock it.
  restoreFromBundle: (file: File, username: string, password: string) => Promise<void>
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  isLoading: true,
  needsSetup: false,
  pendingRecoveryCode: null,
  acknowledgeRecovery: () => {},
  login: async () => {},
  register: async () => {},
  restoreFromBundle: async () => {},
  logout: async () => {},
})

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [needsSetup, setNeedsSetup] = useState(false)
  const [pendingRecoveryCode, setPendingRecoveryCode] = useState<string | null>(null)

  useEffect(() => {
    const init = async () => {
      try {
        const setupRes = await api.get('/api/auth/needs-setup')
        if (setupRes.data.needs_setup) {
          setNeedsSetup(true)
          return
        }
      } catch {
        // backend not ready yet, handled by caller
      }

      const token = localStorage.getItem('token')
      if (token) {
        authService.setToken(token)
        try {
          const res = await api.get('/api/auth/me')
          setUser(res.data)
        } catch {
          authService.setToken(null)
        }
      }
    }

    init().finally(() => setIsLoading(false))
  }, [])

  // The backend returns 423 when the encrypted DB is locked (e.g. after a
  // restart). Drop the session so the router shows the login/unlock screen.
  useEffect(() => {
    const onLocked = () => {
      authService.setToken(null)
      setUser(null)
    }
    window.addEventListener('auth:locked', onLocked)
    return () => window.removeEventListener('auth:locked', onLocked)
  }, [])

  // Auto-trigger backup check when a user successfully logs in / app opens
  useEffect(() => {
    if (user) {
      api.post('/api/backup/auto-check').catch(err => {
        console.error("Auto-backup check failed", err)
      })
    }
  }, [user])

  const login = async (username: string, password: string) => {
    const data = await authService.login(username, password)
    authService.setToken(data.access_token)
    setUser(data.user)
  }

  const register = async (username: string, email: string, password: string) => {
    const response = await api.post('/api/auth/register', { username, email, password })
    const { access_token, user: newUser, recovery_code } = response.data
    // First run on this device: start with the lean sidebar (Supervision,
    // Finanzen and Werkzeuge stay off until the user turns them on).
    seedLeanModuleDefaults()
    authService.setToken(access_token)
    setPendingRecoveryCode(recovery_code as string)
    setUser(newUser)
    setNeedsSetup(false)
  }

  const restoreFromBundle = async (file: File, username: string, password: string) => {
    await backupService.restoreEncryptedBundle(file, username, password)
    // The bundle's vault + DB are in place now; the same password unlocks them.
    await login(username, password)
    setNeedsSetup(false)
  }

  const acknowledgeRecovery = () => setPendingRecoveryCode(null)

  const logout = async () => {
    // Best-effort server-side lock; always clear the local session.
    try {
      await authService.logout()
    } catch {
      // ignore — clearing the token below still logs out client-side
    }
    authService.setToken(null)
    setUser(null)
  }

  return (
    <AuthContext.Provider
      value={{
        user, isLoading, needsSetup, pendingRecoveryCode, acknowledgeRecovery,
        login, register, restoreFromBundle, logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
