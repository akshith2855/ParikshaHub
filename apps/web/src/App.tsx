import React, { useState } from 'react';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { AuthGate } from './components/AuthGate';
import { getStoredSession, setStoredSession, type AuthSession } from './lib/api';
import { CandidatePortal } from './pages/CandidatePortal';
import { AdminDashboard } from './pages/AdminDashboard';
import {
  DepartmentUserPage,
  ExamOfficerPage,
  FinanceOfficerPage,
} from './pages/OfficerFinanceDeptPages';
import { PublicVerifyPage } from './pages/PublicVerifyAndResults';

function RoleHome({ session }: { session: AuthSession }) {
  switch (session.user.role) {
    case 'CANDIDATE':
      return <CandidatePortal />;
    case 'BOARD_ADMIN':
      return <AdminDashboard />;
    case 'EXAM_OFFICER':
      return <ExamOfficerPage />;
    case 'FINANCE_OFFICER':
      return <FinanceOfficerPage />;
    case 'DEPARTMENT_USER':
      return <DepartmentUserPage />;
    default:
      return null;
  }
}

export function App() {
  const [session, setSession] = useState<AuthSession | null>(() => getStoredSession());

  const handleLogin = (next: AuthSession) => {
    setStoredSession(next);
    setSession(next);
  };

  const handleLogout = () => {
    setStoredSession(null);
    setSession(null);
  };

  return (
    <BrowserRouter>
      <div className="min-h-screen bg-slate-50">
        <header className="border-b border-slate-200 bg-white">
          <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3">
            <div className="flex items-center gap-6">
              <Link to="/" className="text-lg font-bold tracking-tight text-indigo-700">
                ParikshaHub
              </Link>
              <nav className="flex gap-4 text-sm font-medium text-slate-600">
                <Link to="/" className="hover:text-slate-900">
                  Workspace
                </Link>
                <Link to="/verify" className="hover:text-slate-900">
                  QR Verify & Results
                </Link>
              </nav>
            </div>
            {session && (
              <div className="flex items-center gap-3 text-xs">
                <span className="rounded bg-slate-100 px-2.5 py-1 font-medium text-slate-700">
                  {session.user.email} ({session.user.role})
                </span>
                <button
                  onClick={handleLogout}
                  className="rounded border border-slate-300 px-2.5 py-1 text-slate-700 hover:bg-slate-100"
                >
                  Sign Out
                </button>
              </div>
            )}
          </div>
        </header>

        <main className="mx-auto max-w-6xl px-4 py-6">
          <Routes>
            <Route path="/verify" element={<PublicVerifyPage />} />
            <Route
              path="*"
              element={session ? <RoleHome session={session} /> : <AuthGate onSuccess={handleLogin} />}
            />
          </Routes>
        </main>
      </div>
    </BrowserRouter>
  );
}
export default App;
