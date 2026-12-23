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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
