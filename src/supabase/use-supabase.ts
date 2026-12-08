import { useMemo } from 'react'
import { useAuth } from '../auth/context'
import { createFirebaseSupabaseClient } from './client'

const url = import.meta.env.VITE_SUPABASE_URL
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY
export const hasSupabaseConfig = Boolean(url && key)

export function useSupabase() {
  const { supabaseAuth, supabaseAccess, getSupabaseAccessToken } = useAuth()
  return useMemo(() => {
    if (supabaseAuth.status !== 'ready' || !supabaseAccess?.isCurrent()) return null

    if (!url || !key) return null
    return createFirebaseSupabaseClient(url, key, supabaseAccess, getSupabaseAccessToken)
  }, [supabaseAuth.status, supabaseAccess, getSupabaseAccessToken])
}
