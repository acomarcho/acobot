import { createRouter, RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { routeTree } from './routeTree.gen';

const router = createRouter({ routeTree });

// Lets links and params be type checked everywhere.
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

// A pressed notification opens its chat in the window that is already there. See public/sw.js.
navigator.serviceWorker?.addEventListener('message', (event) => router.history.push(event.data));

// It also keeps the app's own files, so the app opens without a connection. In development they change all the time.
if (import.meta.env.PROD) navigator.serviceWorker?.register('/sw.js').catch(() => {});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
