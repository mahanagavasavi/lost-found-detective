import { createContext, useContext } from 'react'
import type { User } from '@firebase/auth'

export type SupabaseAuthState =
  | { status: 'idle' | 'pending' | 'ready' }
  | { status: 'error'; message: string }

export interface SupabaseAccess {
  signal: AbortSignal
  isCurrent: () => boolean
}

export interface AuthSession {
  user: User | null
  loading: boolean
  registering: boolean
  unavailable: string | null
  profileWarning: string | null
  supabaseAuth: SupabaseAuthState
  supabaseAccess: SupabaseAccess | null
  retrySupabaseAuth: () => void
  getSupabaseAccessToken: () => Promise<string>
  register: (name: string, email: string, password: string) => Promise<void>
  login: (email: string, password: string) => Promise<void>
  loginWithGoogle: () => Promise<void>
  logout: () => Promise<void>
}

export const AuthContext = createContext<AuthSession | null>(null)

export function useAuth() {
  const session = useContext(AuthContext)
  if (!session) throw new Error('AuthProvider is required')
  return session
}
