import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'
import { validateBrowserSupabaseKey, validateBrowserSupabaseUrl } from './src/supabase/config'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'AUTH_BACKEND_')
  const supabase = loadEnv(mode, '.', 'VITE_SUPABASE_')
  if (supabase.VITE_SUPABASE_URL) validateBrowserSupabaseUrl(supabase.VITE_SUPABASE_URL)
  if (supabase.VITE_SUPABASE_PUBLISHABLE_KEY) validateBrowserSupabaseKey(supabase.VITE_SUPABASE_PUBLISHABLE_KEY)
  return {
    plugins: [react(), tailwind()],
    server: {
      proxy: {
        '/api': env.AUTH_BACKEND_URL || 'http://127.0.0.1:8787',
      },
    },
  }
})
