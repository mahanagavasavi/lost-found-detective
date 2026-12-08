import { useEffect, useRef, type ReactNode } from 'react'
import { Bell, CircleUserRound, ClipboardList, House, Radar, Route, ScanSearch, Search, PackageCheck, ArrowUpRight } from 'lucide-react'
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from './auth/context'

const sections = [
  { to: '/dashboard', label: 'Overview', short: 'Home', icon: House },
  { to: '/reports', label: 'My reports', short: 'Reports', icon: ClipboardList },
  { to: '/matches', label: 'Potential matches', short: 'Matches', icon: Radar },
  { to: '/recovery', label: 'Recovery tracking', short: 'Recovery', icon: Route },
]

export function Brand() {
  return <Link to="/" className="brand"><span className="brand-icon"><ScanSearch size={22} /></span><span>Lost &amp; Found<small>DETECTIVE</small></span></Link>
}

export function Shell() {
  const { profileWarning, supabaseAuth, retrySupabaseAuth } = useAuth()
  const location = useLocation()
  const main = useRef<HTMLElement>(null)
  const notifications = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    window.scrollTo(0, 0)
    main.current?.focus()
    notifications.current?.removeAttribute('open')
  }, [location.pathname])

  return <div className="shell">
    <a href="#main" className="skip">Skip to content</a>
    <aside className="sidebar">
      <Brand />
      <nav aria-label="Workspace" className="side-nav">{sections.map(({ to, label, icon: Icon }) =>
        <NavLink key={to} to={to}><Icon size={19} /> {label}</NavLink>)}</nav>
      <nav aria-label="Report an item" className="side-nav report-nav">
        <NavLink to="/report/lost"><Search size={19} /> Report lost item</NavLink>
        <NavLink to="/report/found"><PackageCheck size={19} /> Report found item</NavLink>
      </nav>
      <div className="sidebar-footer"><NavLink to="/profile"><CircleUserRound size={20} /> Profile</NavLink></div>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <div className="mobile-brand"><Brand /></div>
        <div className="workspace-label">Recovery workspace</div>
        <div className="header-actions">
          <details ref={notifications} className="notifications" onKeyDown={event => {
            if (event.key === 'Escape') {
              notifications.current?.removeAttribute('open')
              notifications.current?.querySelector('summary')?.focus()
            }
          }}>
            <summary className="icon-button" aria-label="Notifications"><Bell size={20} /></summary>
            <div className="notification-panel"><strong>Notifications</strong><p>There are no notifications in this preview.</p></div>
          </details>
          <Link to="/profile" className="icon-button avatar" aria-label="Profile"><CircleUserRound size={21} /></Link>
        </div>
      </header>
      <main id="main" tabIndex={-1} ref={main} className="content">
        {profileWarning && <p className="notice profile-warning" role="status">{profileWarning}</p>}
        {supabaseAuth.status === 'pending' && <p className="notice profile-warning" role="status">Preparing data access…</p>}
        {supabaseAuth.status === 'error' && <div className="profile-warning">
          <p className="notice auth-error" role="alert">{supabaseAuth.message}</p>
          <button type="button" className="button secondary" onClick={retrySupabaseAuth}>Retry data access</button>
        </div>}
        <Outlet />
      </main>
    </div>
    <nav aria-label="Mobile workspace" className="bottom-nav">{sections.map(({ to, short, icon: Icon }) =>
      <NavLink key={to} to={to}><Icon size={20} /><span>{short}</span></NavLink>)}</nav>
  </div>
}

export function Heading({ title, children }: { title: string; children: ReactNode }) {
  return <div className="page-heading"><h1>{title}</h1><p>{children}</p></div>
}

export function ReportActions() {
  return <div className="report-actions">
    <Link to="/report/lost" className="button primary"><Search size={18} /> Report lost item</Link>
    <Link to="/report/found" className="button secondary"><PackageCheck size={18} /> Report found item</Link>
  </div>
}

export function ActionCards() {
  return <div className="action-grid">
    <Link to="/report/lost" className="action-card"><span className="tile-icon"><Search size={22} /></span><span><strong>I lost something</strong><small>Share what went missing and where.</small></span><ArrowUpRight className="card-arrow" size={19} /></Link>
    <Link to="/report/found" className="action-card"><span className="tile-icon mint"><PackageCheck size={22} /></span><span><strong>I found something</strong><small>Help an item find its way home.</small></span><ArrowUpRight className="card-arrow" size={19} /></Link>
  </div>
}

export function HeroArt() {
  return <div className="hero-art" aria-hidden="true"><span className="orbit orbit-outer" /><span className="orbit orbit-inner" /><span className="hero-scan"><ScanSearch size={79} strokeWidth={1.2} /></span><span className="hero-satellite satellite-top"><Search size={25} /></span><span className="hero-satellite satellite-bottom"><PackageCheck size={27} /></span></div>
}
