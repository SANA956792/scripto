import 'dotenv/config';
import express, { Request, Response } from 'express';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  AUDIO_STORAGE_ROOT,
  BRANDING_STORAGE_ROOT,
  createApiApp,
  jsonErrorHandler,
} from './src/api/app.ts';
import { attachLiveDictationWebSocket } from './src/services/liveDictationWs.ts';
import { ensureVapidKeys } from './src/services/pushNotificationService.ts';

const PORT = Number(process.env.PORT) || 3000;

async function createAppServer() {
  await fsp.mkdir(AUDIO_STORAGE_ROOT, { recursive: true });
  await fsp.mkdir(BRANDING_STORAGE_ROOT, { recursive: true });

  const app = createApiApp();

  // Mount Vite middleware in development, static dist in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const hmrEnabled = process.env.DISABLE_HMR !== 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrEnabled,
        ws: hmrEnabled ? undefined : false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.use(jsonErrorHandler);

  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 10 * 60 * 1000;
  httpServer.headersTimeout = 65 * 1000;
  httpServer.keepAliveTimeout = 65 * 1000;
  attachLiveDictationWebSocket(httpServer);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Scripto server listening on http://0.0.0.0:${PORT}`);
    ensureVapidKeys().catch((err) => {
      console.error('Failed to initialize VAPID keys on boot:', err);
    });
  });
}

createAppServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
