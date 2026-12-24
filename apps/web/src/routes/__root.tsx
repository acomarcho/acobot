import { createRootRoute, Outlet } from '@tanstack/react-router';
import { Ctx, useAppState } from '../store';
import { Ring } from '../kit';
import { ThemeProvider } from '../ui';

export const Route = createRootRoute({ component: Root });

function Root() {
  const app = useAppState();
  return (
    <Ctx.Provider value={app}>
      <ThemeProvider>
        {app.ready ? (
          <Outlet />
        ) : (
          <div role="status" aria-label="Connecting" className="late grid h-full place-items-center">
            <Ring className="size-5 text-muted-foreground" />
          </div>
        )}
        {app.ready && !app.online && (
          <p
            role="status"
            className="late fixed inset-x-0 top-2 z-50 mx-auto flex h-8 w-fit items-center gap-2 rounded-md border border-border bg-card px-3 text-xs shadow-float"
          >
            <Ring /> Reconnecting…
          </p>
        )}
      </ThemeProvider>
    </Ctx.Provider>
  );
}
