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
});
