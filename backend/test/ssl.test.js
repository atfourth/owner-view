import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getSslConfig } from '../src/config/db.js';

const prodUrl = 'postgresql://user:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres';
const localUrl = 'postgresql://user:pass@localhost:5432/ironpulse_gym';
const pem = '-----BEGIN CERTIFICATE-----\nMIIBtest\n-----END CERTIFICATE-----\n';

test('local dev database uses no SSL', () => {
  assert.equal(getSslConfig({ nodeEnv: 'development', databaseUrl: localUrl, dbSsl: undefined, caPaths: [], caPem: undefined }), false);
  assert.equal(getSslConfig({ nodeEnv: 'production', databaseUrl: localUrl, dbSsl: undefined, caPaths: [], caPem: undefined }), false);
});

test('CA file found => verified TLS', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-ca-'));
  const caPath = path.join(dir, 'supabase-ca.crt');
  fs.writeFileSync(caPath, pem);
  const cfg = getSslConfig({ nodeEnv: 'production', databaseUrl: prodUrl, dbSsl: undefined, caPaths: [caPath], caPem: undefined });
  assert.equal(cfg.rejectUnauthorized, true);
  assert.equal(cfg.ca, pem);
});

test('DB_SSL_CA PEM => verified TLS', () => {
  const cfg = getSslConfig({ nodeEnv: 'production', databaseUrl: prodUrl, dbSsl: undefined, caPaths: [], caPem: pem });
  assert.equal(cfg.rejectUnauthorized, true);
});

test('strict mode without CA throws (fail closed)', () => {
  assert.throws(
    () => getSslConfig({ nodeEnv: 'production', databaseUrl: prodUrl, dbSsl: 'strict', caPaths: ['/nonexistent/supabase-ca.crt'], caPem: undefined }),
    /strict.*no CA certificate/i
  );
});

test('production without CA falls back to unverified TLS (with warning, not silent)', () => {
  const cfg = getSslConfig({ nodeEnv: 'production', databaseUrl: prodUrl, dbSsl: undefined, caPaths: ['/nonexistent/supabase-ca.crt'], caPem: undefined });
  assert.equal(cfg.rejectUnauthorized, false);
});
