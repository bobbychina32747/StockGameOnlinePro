import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { lazy, Suspense, useRef, type ReactNode } from 'react';
import { useAuthStore } from './store';
import { AppLayout } from './components/Layout/AppLayout';
import ErrorBoundary from './components/UI/ErrorBoundary';
import { useSiteSession } from './hooks/useSiteSession';
const Login = lazy(() => import('./pages/Login/Login'));
const Dashboard = lazy(() => import('./pages/Dashboard/Dashboard'));
const Ranking = lazy(() => import('./pages/Ranking/Ranking'));
const Profile = lazy(() => import('./pages/Profile/Profile'));
const Backtest = lazy(() => import('./pages/Backtest/Backtest'));
const Transactions = lazy(() => import('./pages/Transactions/Transactions'));

function ProtectedRoute({ children }: { children: ReactNode }) {
  const token = useAuthStore((s) => s.token);
  const location = useLocation();
  if (!token) return <Navigate to="/login" state={{ returnTo: location.pathname + location.search + location.hash }} replace />;
  return <>{children}</>;
}

export default function App() {
  const token = useAuthStore((s) => s.token);
  const playerId = useAuthStore((s) => s.user?.id);
  const initialToken = useRef(token);
  const location = useLocation();
  const siteSession = useSiteSession(location.pathname);
  const returnTo = location.state?.returnTo;
  const destination = typeof returnTo === 'string' && /^\/(?!\/)/.test(returnTo) ? returnTo : '/';
  if (!siteSession.ready && token && token === initialToken.current) return <div role="status">正在恢复游戏账号…</div>;

  return (
    <Suspense fallback={<div role="status" aria-live="polite">加载中…</div>}>
    <Routes>
      <Route path="/login" element={token ? <Navigate to={destination} replace /> : <Login {...siteSession} />} />
      <Route
        path="/"
        element={
          <ProtectedRoute>
            <ErrorBoundary label="布局">
              <AppLayout key={playerId} />
            </ErrorBoundary>
          </ProtectedRoute>
        }
      >
        <Route
          index
          element={
            <ErrorBoundary label="交易面板">
              <Dashboard />
            </ErrorBoundary>
          }
        />
        <Route
          path="ranking"
          element={
            <ErrorBoundary label="排行榜">
              <Ranking />
            </ErrorBoundary>
          }
        />
        <Route
          path="backtest"
          element={
            <ErrorBoundary label="回测">
              <Backtest />
            </ErrorBoundary>
          }
        />
        <Route
          path="transactions"
          element={
            <ErrorBoundary label="流水">
              <Transactions />
            </ErrorBoundary>
          }
        />
        <Route
          path="profile"
          element={
            <ErrorBoundary label="个人中心">
              <Profile />
            </ErrorBoundary>
          }
        />
      </Route>
    </Routes>
    </Suspense>
  );
}
