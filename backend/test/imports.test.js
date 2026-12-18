import test from 'node:test';
import assert from 'node:assert/strict';

// Smoke test: importing the route module must not throw.
// Catches TDZ/ReferenceErrors (e.g. `const staff = staff`) that
// `node --check` cannot see but which crash the server on boot.
test('saas routes module imports cleanly', async () => {
  const mod = await import('../src/routes/saas.routes.js');
  assert.ok(mod.default, 'routes module should have a default export');
});
