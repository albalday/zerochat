const test = require('node:test');
const assert = require('node:assert/strict');
const { createMessageQueue } = require('../../js/generation-controller.js');

test('El mensaje pendiente pertenece a una sola conversación y turno y se consume una vez', () => {
  const queue = createMessageQueue();
  assert.equal(queue.enqueue('a', '1', '  ', []), false);
  assert.equal(queue.enqueue('a', '1', 'primero', []), true);
  assert.equal(queue.enqueue('a', '1', 'segundo', []), false);
  assert.equal(queue.take('b', '1'), null);
  assert.equal(queue.take('a', '2'), null);
  assert.equal(queue.take('a', '1').text, 'primero');
  assert.equal(queue.take('a', '1'), null);

  // rebind reata el turnId provisional de un mensaje pendiente al runId real, solo de su sesión y turno.
  assert.equal(queue.enqueue('a', 'prov', 'tercero', []), true);
  assert.equal(queue.rebind('b', 'prov', 'run-1'), false);
  assert.equal(queue.rebind('a', 'otro', 'run-1'), false);
  assert.equal(queue.rebind('a', 'prov', ''), false);
  assert.equal(queue.rebind('a', 'prov', 'run-1'), true);
  assert.equal(queue.take('a', 'run-1').text, 'tercero');
  assert.equal(queue.rebind('a', 'run-1', 'run-2'), false);
});
