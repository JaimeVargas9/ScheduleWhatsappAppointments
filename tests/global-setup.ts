import type { TestProject } from 'vitest/node';

export type TestDbServer = { host: string; port: number; user: string; password: string };

declare module 'vitest' {
  export interface ProvidedContext {
    mysql: TestDbServer;
  }
}

// Integration tests need a MySQL server. CI (or you) can point TEST_DB_* at one; otherwise a
// throwaway server is started with mysql-memory-server (official binary, downloaded once).
export default async function setup(project: TestProject) {
  if (process.env.TEST_DB_HOST) {
    project.provide('mysql', {
      host: process.env.TEST_DB_HOST,
      port: Number(process.env.TEST_DB_PORT ?? 3306),
      user: process.env.TEST_DB_USER ?? 'root',
      password: process.env.TEST_DB_PASSWORD ?? '',
    });
    return;
  }
  const { createDB } = await import('mysql-memory-server');
  const server = await createDB({ version: '8.4.x', logLevel: 'ERROR', dbName: 'test_bootstrap' });
  project.provide('mysql', { host: '127.0.0.1', port: server.port, user: server.username, password: '' });
  return () => server.stop();
}
