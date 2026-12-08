import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Route, Routes } from 'react-router-dom'
import { Shell } from './ui'
import { Landing, Auth, Dashboard, Collection, Profile, Missing } from './pages'
import { Report } from './report'
import { AuthProvider } from './auth/provider'
import { GuestOnly, RequireAuth } from './auth/routes'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode><AuthProvider><BrowserRouter><Routes>
    <Route index element={<Landing />} />
    <Route element={<GuestOnly />}>
      <Route path="login" element={<Auth key="login" />} />
      <Route path="register" element={<Auth key="register" register />} />
    </Route>
    <Route element={<RequireAuth />}>
      <Route element={<Shell />}>
        <Route path="dashboard" element={<Dashboard />} />
        <Route path="report/lost" element={<Report key="lost" kind="lost" />} />
        <Route path="report/found" element={<Report key="found" kind="found" />} />
        <Route path="reports" element={<Collection key="reports" mode="reports" />} />
        <Route path="matches" element={<Collection key="matches" mode="matches" />} />
        <Route path="recovery" element={<Collection key="recovery" mode="recovery" />} />
        <Route path="profile" element={<Profile />} />
      </Route>
    </Route>
    <Route path="*" element={<Missing />} />
  </Routes></BrowserRouter></AuthProvider></StrictMode>,
)
