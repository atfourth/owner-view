import fs from 'node:fs';
import pg from 'pg';
import { env } from './env.js';

const { Pool } = pg;

// Known locations for the Supabase CA certificate. On Render the secret
// file is mounted at /etc/secrets/supabase-ca.crt; the relative paths
// cover local/manual setups. DB_SSL_CA_PATH / DB_CA_CERT_PATH override.
const DEFAULT_CA_PATHS = [
  '/etc/secrets/supabase-ca.crt',
  './supabase-ca.crt',
  '../supabase-ca.crt',
];

let warnedNoCa = false;

function isLocalDatabase(databaseUrl) {
  try {
    const host = new URL(databaseUrl).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

// SSL policy:
// - Local development database (or non-production without DB_SSL=true):
//   no SSL, so local dev keeps working.
// - CA certificate found (env path, known paths, or DB_SSL_CA PEM):
//   encrypted AND certificate-verified (rejectUnauthorized: true).
// - DB_SSL=strict but no CA found: throw at startup (fail closed).
// - Otherwise (production, no CA found): encrypted but unverified, with a
//   loud one-time warning — never silently. This keeps production
//   connecting if the secret-file path ever differs, while making the
//   weaker mode impossible to miss in logs.
export function getSslConfig({
  nodeEnv = env.nodeEnv,
  databaseUrl = env.databaseUrl,
  dbSsl = process.env.DB_SSL,
  caPaths = [
    process.env.DB_SSL_CA_PATH,
    process.env.DB_CA_CERT_PATH,
    ...DEFAULT_CA_PATHS,
  ].filter(Boolean),
  caPem = process.env.DB_SSL_CA,
} = {}) {
  const sslRequested = dbSsl === 'true' || dbSsl === 'strict';
  if (!sslRequested && (nodeEnv !== 'production' || isLocalDatabase(databaseUrl))) {
    return false;
  }

  if (caPem && caPem.includes('BEGIN CERTIFICATE')) {
    return { rejectUnauthorized: true, ca: caPem };
  }

  for (const caPath of caPaths) {
    try {
      if (!fs.existsSync(caPath)) continue;
      const ca = fs.readFileSync(caPath, 'utf8');
      if (ca.includes('BEGIN CERTIFICATE')) {
        return { rejectUnauthorized: true, ca };
      }
      console.warn(`Warning: CA file at ${caPath} does not contain a PEM certificate; ignoring it.`);
    } catch (e) {
      console.warn('Warning: Unable to read CA file at', caPath, e.message);
    }
  }

  if (dbSsl === 'strict') {
    throw new Error(
      `DB_SSL is set to 'strict' but no CA certificate found (looked in: ${caPaths.join(', ')}). ` +
      'Mount the Supabase CA secret file or set DB_SSL_CA_PATH.'
    );
  }

  if (!warnedNoCa) {
    warnedNoCa = true;
    console.warn(
      'WARNING: No database CA certificate found (looked in: ' +
      caPaths.join(', ') +
      '). Connecting with TLS encryption but WITHOUT certificate verification. ' +
      'Mount supabase-ca.crt as a secret file (Render: /etc/secrets/supabase-ca.crt) ' +
      'or set DB_SSL_CA_PATH to enable verification.'
    );
  }
  return { rejectUnauthorized: false };
}

export const pool = new Pool({
  connectionString: env.databaseUrl,
  options: `-c timezone=${process.env.DB_TIMEZONE || 'Asia/Kolkata'}`,
  ssl: getSslConfig(),
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL client error:', err);
});

export async function query(text, params = []) {
  return pool.query(text, params);
}
