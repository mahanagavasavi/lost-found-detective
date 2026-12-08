import { useState, useSyncExternalStore } from 'react'
import type { Auth } from '@firebase/auth'
import { createSupabaseBootstrap } from './supabase-bootstrap'

export function useSupabaseBootstrap(auth: Auth | null) {
  const [bootstrap] = useState(() => createSupabaseBootstrap(() => auth?.currentUser ?? null))
  const snapshot = useSyncExternalStore(bootstrap.subscribe, bootstrap.getSnapshot)
  return { bootstrap, snapshot }
}
