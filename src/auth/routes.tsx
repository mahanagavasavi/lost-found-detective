import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from './context'

export function RequireAuth() {
  const { user, loading, registering } = useAuth()
  const { pathname, search, hash } = useLocation()
  if (loading || registering) return <SessionLoading />
  return user
    ? <Outlet />
    : <Navigate to="/login" replace state={{ returnTo: pathname + search + hash }} />
}

export function GuestOnly() {
  const { user, loading, registering } = useAuth()
  const { state } = useLocation()
  if (loading) return <SessionLoading />
  if (!user || registering) return <Outlet />
  const returnTo: unknown = state?.returnTo
  const destination = typeof returnTo === 'string' && /^\/(dashboard|reports|matches|recovery|profile|report\/(lost|found))(?:\/)?(?:[?#]|$)/i.test(returnTo)
    ? returnTo
    : '/dashboard'
  return <Navigate to={destination} replace />
}

function SessionLoading() {
  return <main className="auth-layout"><p className="panel auth-card" role="status">Restoring your session…</p></main>
}
