export async function startDesktopBackend({
  workspace,
  port = 0,
  cli = null,
  syncTimeoutMs = 120_000,
  startServerImpl,
}) {
  const startServer = startServerImpl ?? (await import('../server.mjs')).startServer;
  const instance = await startServer({ workspace, port, cli, syncTimeoutMs });
  let closed = false;

  return {
    url: instance.url,
    port: instance.port,
    server: instance.server,
    close: () => new Promise((resolve) => {
      if (closed) {
        resolve();
        return;
      }
      closed = true;
      instance.server.close(() => resolve());
    }),
  };
}

export function isAllowedAppUrl(targetUrl, appUrl) {
  try {
    return new URL(targetUrl).origin === new URL(appUrl).origin;
  } catch {
    return false;
  }
}

export function isExternalHttpUrl(targetUrl) {
  try {
    const protocol = new URL(targetUrl).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
