const test = require('node:test');
const assert = require('node:assert');
const { normalizeServices, price, MAX_SERVICES } = require('../src/utils/services');

test('a price as typed, or none', () => {
  assert.strictEqual(price('110'), 110);
  assert.strictEqual(price('$1,250.50'), 1250.5);
  assert.strictEqual(price(75.004), 75);
  assert.strictEqual(price(''), null);
  assert.strictEqual(price(null), null);
  assert.strictEqual(price('varies'), null);
  assert.strictEqual(price(-5), null);
  assert.strictEqual(price(0), 0);
});

test('services are kept by name, once, in order', () => {
  const out = normalizeServices([
    { id: 'svc_a', name: '  Lawn   mowing ', description: ' Mow, trim, edge ', price: '55' },
    { name: '', description: 'no name', price: 10 },
    { name: 'lawn mowing', price: 60 },
    { id: 'svc_a', name: 'Bed edging', price: '' },
    null,
    'nonsense',
  ]);
  assert.strictEqual(out.length, 2);
  assert.deepStrictEqual(out[0], { id: 'svc_a', name: 'Lawn mowing', description: 'Mow, trim, edge', price: 55 });
  assert.strictEqual(out[1].name, 'Bed edging');
  assert.strictEqual(out[1].price, null);
  assert.strictEqual(out[1].description, '');
  assert.notStrictEqual(out[1].id, 'svc_a', 'an id is not used twice');
});

test('anything that is not a list is an empty list, and the list is capped', () => {
  assert.deepStrictEqual(normalizeServices(null), []);
  assert.deepStrictEqual(normalizeServices({ name: 'x' }), []);
  const many = Array.from({ length: MAX_SERVICES + 20 }, (_, i) => ({ name: 'Service ' + i }));
  assert.strictEqual(normalizeServices(many).length, MAX_SERVICES);
});
