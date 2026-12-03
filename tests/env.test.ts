import { describe, expect, it } from 'vitest';
import { dbConfig, parseEnv } from '../src/config/env.js';

const base = {
  ADMIN_USER: 'admin',
  ADMIN_PASSWORD: '12345678',
  DB_USER: 'agendo',
  DB_PASSWORD: 'x',
  DB_NAME: 'agendo',
};

describe('parseEnv', () => {
  it('aplica valores por defecto y normaliza los números de prueba', () => {
    const env = parseEnv({ ...base, ALLOWED_TEST_NUMBERS: '+34 600 111 222, 34611222333,,' });
    expect(env.PORT).toBe(3000);
    expect(env.OLLAMA_MODEL).toBe('qwen3:8b');
    expect(env.ALLOWED_TEST_NUMBERS).toEqual(['34600111222', '34611222333']);
    expect(dbConfig(env)).toMatchObject({
      host: '127.0.0.1',
      port: 3306,
      user: 'agendo',
      database: 'agendo',
    });
  });

  it('falla con un mensaje claro si la contraseña inicial del panel es corta', () => {
    expect(() => parseEnv({ ...base, ADMIN_PASSWORD: '1234' })).toThrow(/ADMIN_PASSWORD/);
    expect(parseEnv({ ...base, ADMIN_PASSWORD: undefined }).ADMIN_PASSWORD).toBeUndefined();
  });

  it('exige los datos de MySQL o DATABASE_URL', () => {
    expect(() => parseEnv({ ADMIN_USER: 'a', ADMIN_PASSWORD: '12345678' })).toThrow(/DB_NAME/);
    const env = parseEnv({
      ADMIN_USER: 'a',
      ADMIN_PASSWORD: '12345678',
      DATABASE_URL: 'mysql://bot:p%40ss@db.local:3307/citas',
    });
    expect(dbConfig(env)).toMatchObject({
      host: 'db.local',
      port: 3307,
      user: 'bot',
      password: 'p@ss',
      database: 'citas',
    });
    expect(() => parseEnv({ ...base, DATABASE_URL: 'postgres://x' })).toThrow(/mysql:\/\//);
  });
});
