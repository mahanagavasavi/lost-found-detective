import { lazy, Suspense, useState, type FormEvent } from 'react'
import { ArrowRight, Fingerprint, LogOut, MapPin, Radar, ShieldCheck } from 'lucide-react'
import { Link, useLocation } from 'react-router-dom'
import { useAuth } from './auth/context'
import { authErrorMessage } from './auth/errors'
import { ActionCards, Brand, Heading, HeroArt } from './ui'

const ReportList = lazy(() => import('./reports/report-list'))
const Matches = lazy(() => import('./matches/matches'))
const Verifications = lazy(() => import('./verifications/verifications'))

function SavedReports({ recent = false }: { recent?: boolean }) {
  return <Suspense fallback={<p className="panel empty" role="status">Loading reports…</p>}>
    <ReportList recent={recent} />
  </Suspense>
}

export function Landing() {
  const { user } = useAuth()
  return <div className="public-layout">
    <header className="public-header"><Brand /><nav aria-label="Account">{user ? <Link className="button primary" to="/dashboard">Open workspace</Link> : <><Link className="button secondary" to="/login">Log in</Link><Link className="button primary" to="/register">Create account</Link></>}</nav></header>
    <main className="landing">
      <section className="hero landing-hero"><div><p className="eyebrow"><MapPin size={15} /> Across India</p><h1>Lost something?<br />Let’s find it.</h1><p>Report a missing item or help return something you found. See how intelligent matching and private ownership checks can bring items home.</p><Link className="button light" to="/dashboard">Explore the workspace <ArrowRight size={18} /></Link></div><HeroArt /></section>
      <section className="landing-section"><h2>Start with a report</h2><ActionCards /></section>
      <section className="landing-section feature-grid" aria-label="How recovery works">
        <div className="panel feature"><Radar /><h3>Intelligent matching</h3><p>Potential matches will use photos, descriptions, timing and location.</p></div>
        <div className="panel feature"><Fingerprint /><h3>Private verification</h3><p>Keep distinctive details private so the owner can describe them independently.</p></div>
        <div className="panel feature"><ShieldCheck /><h3>Coordinated return</h3><p>Recovery will guide both people through an agreed handoff after verification.</p></div>
      </section>
    </main>
  </div>
}

export function Auth({ register = false }: { register?: boolean }) {
  const { register: createAccount, login, loginWithGoogle, unavailable } = useAuth()
  const { state } = useLocation()
  const [pending, setPending] = useState<'email' | 'google' | null>(null)
  const [error, setError] = useState('')

  async function authenticate(method: 'email' | 'google', action: () => Promise<void>) {
    if (pending || unavailable) return
    setError('')
    setPending(method)
    try {
      await action()
    } catch (failure) {
      setError(authErrorMessage(failure))
    } finally {
      setPending(null)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const email = String(fields.get('email')).trim()
    const password = String(fields.get('password'))
    const name = String(fields.get('name') ?? '').trim()
    if (register && !name) {
      setError('Enter your full name.')
      return
    }
    void authenticate('email', () => register ? createAccount(name, email, password) : login(email, password))
  }
  const disabled = Boolean(pending || unavailable)
  return <main className="auth-layout">
    <Brand />
    <section className="panel auth-card">
      <Heading title={register ? 'Create your account' : 'Welcome back'}>{register ? 'Create an account to report items and track their recovery.' : 'Log in to access your recovery workspace.'}</Heading>
      <form onSubmit={submit} className="form-flow" aria-busy={pending === 'email'}>
        {register && <label>Full name<input name="name" required maxLength={100} autoComplete="name" disabled={disabled} /></label>}
        <label>Email address<input name="email" required type="email" autoComplete="email" placeholder="you@example.com" disabled={disabled} /></label>
        <label>Password<input name="password" required minLength={register ? 8 : undefined} type="password" autoComplete={register ? 'new-password' : 'current-password'} disabled={disabled} /></label>
        <button className="button primary" type="submit" disabled={disabled}>{pending === 'email' ? (register ? 'Creating account…' : 'Logging in…') : (register ? 'Create account' : 'Log in')} <ArrowRight size={18} /></button>
      </form>
      <button className="button secondary google-button" type="button" disabled={disabled} onClick={() => void authenticate('google', loginWithGoogle)}>{pending === 'google' ? 'Opening Google sign-in…' : 'Continue with Google'}</button>
      {pending && <p className="sr-only" role="status">{pending === 'google' ? 'Waiting for Google sign-in.' : (register ? 'Creating your account.' : 'Signing you in.')}</p>}
      {(unavailable || error) && <p role="alert" className="notice auth-error">{unavailable || error}</p>}
      <p className="auth-switch">{register ? 'Already have an account?' : 'New here?'} <Link to={register ? '/login' : '/register'} state={state}>{register ? 'Log in' : 'Create an account'}</Link></p>
    </section>
  </main>
}

export function Dashboard() {
  return <>
    <Heading title="Overview">Report an item, review potential matches and follow your recovery progress.</Heading>
    <section className="hero"><div><p className="eyebrow"><ShieldCheck size={16} /> PRIVATE BY DESIGN</p><h2>Bring lost items<br />back home.</h2><p>A clear place to start when something goes missing or turns up.</p><Link to="/report/lost" className="button light">Start a report <ArrowRight size={17} /></Link></div><HeroArt /></section>
    <section className="dashboard-section"><h2>Report an item</h2><ActionCards /></section>
    <section className="dashboard-section"><h2>Recent reports</h2><SavedReports recent /><Link to="/reports" className="text-link">My reports <ArrowRight size={17} /></Link></section>
  </>
}

export function Collection({ mode }: { mode: 'reports' | 'matches' | 'recovery' }) {
  if (mode === 'reports') return <><Heading title="My reports">Find the items you reported lost or found.</Heading><SavedReports /></>
  if (mode === 'matches') return <>
    <Heading title="Potential matches">Review suggested pairs. The ranking score is a starting point for ownership verification.</Heading>
    <Suspense fallback={<p className="panel empty" role="status">Loading matches…</p>}><Matches /></Suspense>
  </>
  return <>
    <Heading title="Recovery tracking">Follow ownership verification and handoff progress.</Heading>
    <Suspense fallback={<p className="panel empty" role="status">Loading verifications…</p>}><Verifications /></Suspense>
  </>
}

export function Profile() {
  const { user, logout } = useAuth()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function logOut() {
    setError('')
    setPending(true)
    try {
      await logout()
    } catch (failure) {
      setError(authErrorMessage(failure))
    } finally {
      setPending(false)
    }
  }

  return <><Heading title="Profile">View your signed-in account.</Heading><section className="panel form-panel"><h2>Account</h2><dl className="account-details">
    {user?.displayName && <div><dt>Name</dt><dd>{user.displayName}</dd></div>}
    {user?.email && <div><dt>Email address</dt><dd>{user.email}</dd></div>}
  </dl><div className="report-actions"><button className="button secondary" type="button" disabled={pending} onClick={() => void logOut()}><LogOut size={18} />{pending ? 'Logging out…' : 'Log out'}</button></div>
    {error && <p className="notice auth-error" role="alert">{error}</p>}
  </section></>
}

export function Missing() {
  return <main className="auth-layout"><Brand /><section className="panel auth-card"><Heading title="Page unavailable">This address doesn’t lead to a workspace page.</Heading><Link to="/" className="button primary">Go home <ArrowRight size={17} /></Link></section></main>
}
