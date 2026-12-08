export function validateBrowserSupabaseKey(value: string) {
  const key = value.trim()
  if (/^sb_publishable_[\w-]+$/.test(key)) return key

  // Legacy project keys are JWTs. Only the anon role is suitable for Vite.
  if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) {
    try {
      const payload = key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
      if (JSON.parse(atob(payload))?.role === 'anon') return key
    } catch {
      // Return the same configuration error for every rejected key.
    }
  }

  throw new Error('VITE_SUPABASE_PUBLISHABLE_KEY must be a Supabase publishable or legacy anon key.')
}

export function validateBrowserSupabaseUrl(value: string) {
  try {
    const url = new URL(value.trim())
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if ((url.protocol === 'https:' || (local && url.protocol === 'http:'))
      && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/') {
      return url.origin
    }
  } catch {
    // Report the setting name without including the input.
  }
  throw new Error('VITE_SUPABASE_URL must be the Supabase project origin.')
}
