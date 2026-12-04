import { createApiApp, jsonErrorHandler } from '../src/api/app.ts';

const app = createApiApp();
app.use(jsonErrorHandler);

export default app;
