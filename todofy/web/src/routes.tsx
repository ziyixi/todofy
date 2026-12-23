import { Navigate, type RouteObject } from 'react-router';
import { Shell } from './components/Shell';
import { BudgetPage } from './pages/BudgetPage';
import { DigestPage } from './pages/DigestPage';
import { EventDetailPage } from './pages/EventDetailPage';
import { EventsPage } from './pages/EventsPage';
import { HealthPage } from './pages/HealthPage';
import { MorePage } from './pages/MorePage';
import { NotFoundPage } from './pages/NotFoundPage';
import { RouteError } from './pages/RouteError';
import { SetupPage } from './pages/SetupPage';

export const routes: RouteObject[] = [
  {
    path: '/',
    element: <Shell />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <Navigate to="/digest" replace /> },
      // 关注 is a choice of 事件; its old address leads there.
      { path: 'attention', element: <Navigate to="/events?state=attention&range=all" replace /> },
      { path: 'events', element: <EventsPage /> },
      { path: 'events/:eventId', element: <EventDetailPage /> },
      { path: 'digest', element: <DigestPage /> },
      { path: 'budget', element: <BudgetPage /> },
      // Not /health: the gateway answers that it runs there, so a link to the page or a reload would show JSON.
      { path: 'status', element: <HealthPage /> },
      { path: 'setup', element: <SetupPage /> },
      { path: 'more', element: <MorePage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
];
