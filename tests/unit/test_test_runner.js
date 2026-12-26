const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const runnerUrl = pathToFileURL(path.resolve(__dirname, '../../scripts/test-runner.mjs')).href;

test('test-runner - selectChangedFiles cubre infrastructure en helpers y no escala tests individuales', async () => {
  const { selectChangedFiles } = await import(runnerUrl);

  const fromHelper = selectChangedFiles(['tests/helpers/backend-env.js']);
  assert.ok(fromHelper.includes('tests/infrastructure/test_local_server.js'));
  assert.ok(fromHelper.includes('tests/unit/test_state.js'));
  assert.ok(fromHelper.includes('tests/browser/browser_startup.test.js'));

  assert.deepEqual(
    selectChangedFiles(['tests/browser/browser_sidebar.test.js']),
    ['tests/browser/browser_sidebar.test.js']
  );

  const fromPyHelper = selectChangedFiles(['tests/infrastructure/py/backend.py']);
  assert.ok(fromPyHelper.includes('tests/infrastructure/py/test_storage.py'));
  assert.ok(!fromPyHelper.includes('tests/unit/test_state.js'));

  const fromFixture = selectChangedFiles(['tests/fixtures/mcp/contract.json']);
  assert.ok(fromFixture.includes('tests/infrastructure/py/test_mcp_services.py'));
  assert.ok(fromFixture.includes('tests/unit/test_ui_mcp.js'));

  assert.deepEqual(selectChangedFiles(['docs/architecture.md', '.zerochat/plan.md']), []);
  assert.deepEqual(selectChangedFiles(['tests/unit/test_deleted_nonexistent.js']), []);
});

test('test-runner - runWithConcurrency respeta el límite y conserva el orden de salida', async () => {
  const { runWithConcurrency } = await import(runnerUrl);

  assert.deepEqual(await runWithConcurrency([], 2, async () => assert.fail('no debe invocarse')), []);

  let inFlight = 0;
  let maxInFlight = 0;
  const resolvers = [];
  const promise = runWithConcurrency([10, 20, 30, 40, 50], 2, (value, index) => new Promise(resolve => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    resolvers[index] = () => {
      inFlight -= 1;
      resolve(value * 2);
    };
  }));

  await new Promise(setImmediate);
  assert.equal(inFlight, 2);
  // Resuelve primero el segundo para verificar que el resultado conserva el orden original.
  resolvers[1]();
  await new Promise(setImmediate);
  assert.equal(inFlight, 2);
  resolvers[0]();
  await new Promise(setImmediate);
  resolvers[3]();
  await new Promise(setImmediate);
  resolvers[2]();
  await new Promise(setImmediate);
  resolvers[4]();

  assert.deepEqual(await promise, [20, 40, 60, 80, 100]);
  assert.equal(maxInFlight, 2);
});
