import { useLayoutEffect, useState, type ReactNode } from 'react'
import {
  createUserWithEmailAndPassword, GoogleAuthProvider, onAuthStateChanged, onIdTokenChanged,
  signInWithEmailAndPassword, signInWithPopup, signOut, updateProfile, type User,
} from '@firebase/auth'
import { AuthContext } from './context'
import { initializeFirebaseAuth } from './firebase'
import { useSupabaseBootstrap } from './use-supabase-bootstrap'

const initialization = (() => {
  try {
    const auth = initializeFirebaseAuth()
    return { auth, error: auth ? null : 'Sign-in is unavailable until Firebase Web App settings are configured.' }
  } catch {
    return { auth: null, error: 'Firebase Authentication could not initialize. Check the Web App settings and reload.' }
  }
})()

export function AuthProvider({ children }: { children: ReactNode }) {
  const { auth } = initialization
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(Boolean(auth))
  const [registering, setRegistering] = useState(false)
  const [unavailable, setUnavailable] = useState(initialization.error)
  const [profileWarning, setProfileWarning] = useState<string | null>(null)
  const { bootstrap, snapshot } = useSupabaseBootstrap(auth)

  useLayoutEffect(() => {
    if (!auth) return
    bootstrap.resume()
    const unsubscribeAuth = onAuthStateChanged(auth, currentUser => {
      if (auth.currentUser !== currentUser) return
      bootstrap.setUser(currentUser)
      setUser(currentUser)
      if (!currentUser) setProfileWarning(null)
      setLoading(false)
    }, () => {
      bootstrap.clear()
      setUnavailable('Your session could not be restored. Reload the page to try again.')
      setUser(null)
      setLoading(false)
    })
    const unsubscribeToken = onIdTokenChanged(auth, bootstrap.checkToken)
    return () => {
      unsubscribeAuth()
      unsubscribeToken()
      bootstrap.dispose()
    }
  }, [auth, bootstrap])

  function requireAuth() {
    if (!auth || unavailable) throw new Error('Firebase Authentication is unavailable')
    return auth
  }

  async function register(name: string, email: string, password: string) {
    const client = requireAuth()
    setRegistering(true)
    setProfileWarning(null)
    try {
      const credential = await createUserWithEmailAndPassword(client, email, password)
      try {
        await updateProfile(credential.user, { displayName: name })
      } catch {
        setProfileWarning('Your account was created, but your display name could not be saved.')
      }
    } finally {
      setRegistering(false)
    }
  }

  async function login(email: string, password: string) {
    await signInWithEmailAndPassword(requireAuth(), email, password)
  }

  async function loginWithGoogle() {
    await signInWithPopup(requireAuth(), new GoogleAuthProvider())
  }

  async function logout() {
    const client = requireAuth()
    const previous = client.currentUser
    bootstrap.clear()
    try {
      await signOut(client)
      setProfileWarning(null)
    } catch (failure) {
      if (client.currentUser === previous) bootstrap.setUser(previous)
      throw failure
    }
  }

  return <AuthContext.Provider value={{
    user, loading, registering, unavailable, profileWarning,
    supabaseAuth: snapshot.state, supabaseAccess: snapshot.access, retrySupabaseAuth: bootstrap.retry,
    getSupabaseAccessToken: snapshot.getAccessToken,
    register, login, loginWithGoogle, logout,
  }}>
    {children}
  </AuthContext.Provider>
}
