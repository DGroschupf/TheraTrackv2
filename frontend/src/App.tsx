import { HashRouter, Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider } from './contexts/AuthContext'
import { ToastProvider } from './contexts/ToastContext'
import { PageLayout } from './components/PageLayout'
import { SectionTabs } from './components/SectionTabs'
import {
  SESSION_TABS, EDUCATION_TABS, SUPERVISION_TABS, FINANCE_TABS,
} from './navigation'

import Dashboard from './pages/Dashboard'
import EducationProgress from './pages/EducationProgress'
import EducationSettings from './pages/EducationSettings'
import SessionManager from './pages/SessionManager'
import SessionPlanner from './pages/SessionPlanner'
import SessionProtocols from './pages/SessionProtocols'
import Prognose from './pages/Prognose'
import PatientManagement from './pages/PatientManagement'
import Finances from './pages/Finances'
import Scenarios from './pages/Scenarios'
import Settings from './pages/Settings'
import Wiki from './pages/Wiki'
import SessionWorkspace from './pages/SessionWorkspace'
import SupervisionList from './pages/SupervisionList'
import SupervisorManager from './pages/SupervisorManager'

function App() {
  return (
    <AuthProvider>
      <ToastProvider>
      <HashRouter>
        <Routes>
          <Route path="/" element={<PageLayout />}>
            <Route index element={<Dashboard />} />

            <Route path="sessions" element={<SectionTabs tabs={SESSION_TABS} />}>
              <Route index element={<SessionManager />} />
              <Route path="planner" element={<SessionPlanner />} />
            </Route>
            <Route path="session/:id" element={<SessionWorkspace />} />

            {/* Protokolle, Diagnosen, Anträge und Aufnahmen — the writing side of
                the app, top-level because it is where most time is spent. */}
            <Route path="dokumentation" element={<SessionProtocols />} />

            <Route path="patients" element={<PatientManagement />} />

            <Route path="ausbildung" element={<SectionTabs tabs={EDUCATION_TABS} />}>
              <Route index element={<EducationProgress />} />
              <Route path="prognose" element={<Prognose />} />
              <Route path="settings" element={<EducationSettings />} />
            </Route>

            <Route path="supervision" element={<SectionTabs tabs={SUPERVISION_TABS} />}>
              <Route index element={<SupervisionList />} />
              <Route path="supervisors" element={<SupervisorManager />} />
            </Route>

            <Route path="finanzen" element={<SectionTabs tabs={FINANCE_TABS} />}>
              <Route index element={<Finances />} />
              <Route path="szenarien" element={<Scenarios />} />
            </Route>

            <Route path="wiki" element={<Wiki />} />

            <Route path="einstellungen" element={<Settings />} />

            {/* Pre-restructure deep links (bookmarks, older builds). */}
            <Route path="prognose" element={<Navigate to="/ausbildung/prognose" replace />} />
            <Route path="szenarien" element={<Navigate to="/finanzen/szenarien" replace />} />
            <Route path="sessions/protocols" element={<Navigate to="/dokumentation" replace />} />
            <Route path="aufnahme" element={<Navigate to="/dokumentation" replace />} />
            <Route path="werkzeuge" element={<Navigate to="/wiki" replace />} />
            <Route path="werkzeuge/aufnahme" element={<Navigate to="/dokumentation" replace />} />
          </Route>
        </Routes>
      </HashRouter>
      </ToastProvider>
    </AuthProvider>
  )
}

export default App
