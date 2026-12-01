import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { backfillSales, iterateSalesPages, retryingFetch } from '../airtable-native/backfill_sales_api.mjs';
import { deduplicateSaleRecords, normalizeSale } from '../lib/sync-core.mjs';

const json = (body) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const asyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const file = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('converts integer cents, preserves currency, and normalizes sale time', () => {
  const fields = normalizeSale({
    sale_id: 'sale-A', price: '2499', sale_timestamp: '2025-03-15 22:01:02 UTC',
    email: 'buyer@example.com', currency: 'usd', product_id: 'product-A',
  });
  assert.deepEqual(fields, {
    'Sale ID': 'sale-A', 'Buyer Email': 'buyer@example.com', 'Product ID': 'product-A',
    Currency: 'USD', 'Sale Time': '2025-03-15T22:01:02.000Z', Amount: 24.99,
  });
  assert.throws(() => normalizeSale({ id: 'sale-A', price: '4.50' }), /integer in cents/);
});

test('retains free sales in both formats and omits an absent amount', () => {
  assert.equal(normalizeSale('sale_id=free&price=0&currency=usd').Amount, 0);
  assert.equal(normalizeSale({ id: 'free', price: 0 }, { source: 'api' }).Amount, 0);
  assert.equal(Object.hasOwn(normalizeSale({ sale_id: 'sparse' }), 'Amount'), false);
});

test('text fields serialize variants and custom fields with nesting and stable keys', () => {
  const fields = normalizeSale({
    id: 'sale-A', variants: '{"Size":"Small","Colour":"Blue"}',
    custom_fields: { Team: { seats: 4, admin: true }, Notes: ['Hi', 'Å'] },
  }, { source: 'api' });
  assert.equal(fields.Variants, '{"Colour":"Blue","Size":"Small"}');
  assert.equal(fields['Custom Fields'], '{"Notes":["Hi","Å"],"Team":{"admin":true,"seats":4}}');
  assert.equal(normalizeSale({ id: 'legacy', variants: 'Digital edition' }).Variants, 'Digital edition');
});

test('decodes form fields, bracket keys, and repeated selections', () => {
  const form = new URLSearchParams([
    ['sale_id', 'sale+A'], ['email', 'buyer+sync@example.com'], ['variants[Size]', 'Large'],
    ['variants[Extras][]', 'Audio'], ['variants[Extras][]', 'PDF'], ['custom_fields[Note]', 'Hello world'],
  ]).toString();
  const fields = normalizeSale(form);
  assert.equal(fields['Sale ID'], 'sale+A');
  assert.equal(fields['Buyer Email'], 'buyer+sync@example.com');
  assert.equal(fields.Variants, '{"Extras":["Audio","PDF"],"Size":"Large"}');
  assert.equal(fields['Custom Fields'], '{"Note":"Hello world"}');
});

test('refund and dispute events produce sparse patches with no stale false flags', () => {
  assert.deepEqual(normalizeSale({ sale_id: 'sale-A', price: 100, created_at: 'ignored' }, { eventType: 'refund' }), {
    'Sale ID': 'sale-A', Refunded: true,
  });
  assert.deepEqual(normalizeSale({ sale_id: 'sale-A', refunded: 'false', partially_refunded: 'true' }, { eventType: 'refund' }), {
    'Sale ID': 'sale-A', 'Partially Refunded': true,
  });
  assert.deepEqual(normalizeSale({ sale_id: 'sale-A' }, { eventType: 'dispute' }), { 'Sale ID': 'sale-A', Disputed: true });
  assert.deepEqual(normalizeSale({ sale_id: 'sale-A' }, { eventType: 'dispute_won' }), { 'Sale ID': 'sale-A', 'Dispute Won': true });
  assert.deepEqual(normalizeSale({ id: 'sale-A', refunded: false, disputed: false, chargedback: true }, { source: 'api' }), {
    'Sale ID': 'sale-A', 'Charged Back': true,
  });
  assert.equal(normalizeSale({ sale_id: 'sale-A' }, { eventType: 'cancellation' }), null);
  assert.throws(() => normalizeSale({ id: 'refund-id' }, { eventType: 'refund' }), /sale identifier/);
  assert.deepEqual(normalizeSale({ id: 'refund-id', event: 'refund', sale: { id: 'sale-A' } }), {
    'Sale ID': 'sale-A', Refunded: true,
  });
});

test('deduplicates same-sale batch entries while retaining fields from sparse patches', () => {
  assert.deepEqual(deduplicateSaleRecords([
    { fields: { 'Sale ID': 'one', Amount: 0 } },
    { fields: { 'Sale ID': 'two', Amount: 2 } },
    { fields: { 'Sale ID': 'one', Refunded: true } },
  ]), [
    { fields: { 'Sale ID': 'one', Amount: 0, Refunded: true } },
    { fields: { 'Sale ID': 'two', Amount: 2 } },
  ]);
});

test('Airtable adapter upserts duplicate webhooks and retains the refund on replay', async () => {
  const rows = new Map();
  const run = new asyncFunction('input', 'output', 'base', 'fetch', await file('airtable-native/gumroad_ping_automation.js'));
  const sale = { sale_id: 'same-sale', price: '4950', refunded: 'false' };
  for (const config of [{ payload: sale }, { payload: JSON.stringify(sale) },
    { payload: 'sale_id=same-sale', eventType: 'refund' }, { payload: sale }]) {
    await run({ config: () => config, secret: { airtableToken: 'fake-token' } },
      { set: (key, value) => assert.deepEqual([key, value], ['result', 'upserted']) },
      { id: 'appExample', getTable: () => ({ id: 'tblExample' }) },
      async (url, options) => {
        assert.equal(url, 'https://api.airtable.com/v0/appExample/tblExample');
        assert.equal(options.method, 'PATCH');
        const request = JSON.parse(options.body);
        assert.deepEqual(request.performUpsert, { fieldsToMergeOn: ['Sale ID'] });
        assert.equal(request.records.length, 1);
        const { fields } = request.records[0];
        const saleId = fields['Sale ID'];
        rows.set(saleId, { ...rows.get(saleId), ...fields });
        return json({ records: [request.records[0]] });
      });
  }
  assert.deepEqual([...rows.values()], [{ 'Sale ID': 'same-sale', Amount: 49.5, Refunded: true }]);
});

test('paginates page_key across empty pages and preserves the original date range and token', async () => {
  const calls = [];
  const cursor = 'a+b/=';
  const pages = [];
  for await (const sales of iterateSalesPages({
    accessToken: 'test-gumroad-token', after: '2025-02-01', before: '2025-02-14',
    fetchImpl: async (url) => {
      assert.equal(url.origin, 'https://api.gumroad.com');
      assert.equal(url.pathname, '/v2/sales');
      assert.equal(url.searchParams.get('access_token'), 'test-gumroad-token');
      assert.equal(url.searchParams.get('after'), '2025-02-01');
      assert.equal(url.searchParams.get('before'), '2025-02-14');
      calls.push(url.searchParams.get('page_key'));
      if (calls.length === 1) return json({ success: true, sales: [{ id: 'one' }],
        next_page_url: `/v2/sales?page_key=${encodeURIComponent(cursor)}&access_token=untrusted` });
      if (calls.length === 2) return json({ success: true, sales: [], next_page_key: 'last' });
      return json({ success: true, sales: [{ id: 'three' }] });
    },
  })) pages.push(sales);
  assert.deepEqual(calls, [null, cursor, 'last']);
  assert.deepEqual(pages, [[{ id: 'one' }], [], [{ id: 'three' }]]);
});

test('halts on a repeated cursor or a pagination link on a different origin', async () => {
  const repeated = iterateSalesPages({ accessToken: 'test-token',
    fetchImpl: async () => json({ success: true, sales: [], next_page_key: 'again' }) });
  await repeated.next();
  await assert.rejects(repeated.next(), /repeated a sales page_key/);

  const foreign = iterateSalesPages({ accessToken: 'test-token',
    fetchImpl: async () => json({ success: true, sales: [], next_page_url: 'https://example.com/v2/sales?page_key=1' }) });
  await assert.rejects(foreign.next(), /invalid sales pagination link/);
});

test('backs off exponentially on 429 and honors Retry-After', async () => {
  const waits = [];
  const responses = [
    new Response(null, { status: 429 }),
    new Response(null, { status: 429 }),
    new Response(null, { status: 429, headers: { 'Retry-After': '7' } }),
    json({ ok: true }),
  ];
  const result = await retryingFetch('https://example.com', {}, {
    fetchImpl: async () => responses.shift(), sleep: async (ms) => waits.push(ms),
  });
  assert.deepEqual(await result.json(), { ok: true });
  assert.deepEqual(waits, [1000, 2000, 7000]);

  await assert.rejects(retryingFetch('https://example.com', {}, {
    fetchImpl: async () => new Response(null, { status: 429 }), sleep: async () => {}, maxRetries: 1,
  }), /HTTP 429/);
});

test('CLI reconciles records in Airtable batches of at most 10 and retries the same batch', async () => {
  const requests = [];
  const waits = [];
  const summary = await backfillSales({
    gumroadToken: 'test-gumroad-token', airtableToken: 'test-airtable-token', baseId: 'appExample',
    airtableIntervalMs: 0, sleep: async (ms) => waits.push(ms),
    fetchImpl: async (url, options) => {
      if (url.hostname === 'api.gumroad.com') {
        const sales = Array.from({ length: 12 }, (_, index) => ({ id: `sale-${index}`, price: index }));
        sales.push({ id: 'sale-0', refunded: true });
        return json({ success: true, sales });
      }
      assert.equal(url.toString(), 'https://api.airtable.com/v0/appExample/Sales');
      assert.equal(options.method, 'PATCH');
      assert.equal(options.headers.Authorization, 'Bearer test-airtable-token');
      const request = JSON.parse(options.body);
      assert.deepEqual(request.performUpsert, { fieldsToMergeOn: ['Sale ID'] });
      requests.push(request.records);
      if (requests.length === 1) return new Response(null, { status: 429 });
      return json({ records: request.records });
    },
  });
  assert.deepEqual(summary, { pages: 1, salesRead: 13, recordsPrepared: 12, recordsUpserted: 12, dryRun: false });
  assert.deepEqual(requests.map((batch) => batch.length), [10, 10, 2]);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(requests[0][0].fields, { 'Sale ID': 'sale-0', Amount: 0, Refunded: true });
  assert.deepEqual(waits, [30_000]);
});

test('CLI dry run requires no Airtable credentials and issues no writes', async () => {
  const summary = await backfillSales({ gumroadToken: 'test', dryRun: true, fetchImpl: async (url, options) => {
    assert.equal(url.hostname, 'api.gumroad.com');
    assert.equal(options.method, undefined);
    return json({ success: true, sales: [{ id: 'dry-sale', price: 0 }] });
  } });
  assert.deepEqual(summary, { pages: 1, salesRead: 1, recordsPrepared: 1, recordsUpserted: 0, dryRun: true });
});

test('n8n workflow routes Ping and schedules into the shared upsert path', async () => {
  const workflow = JSON.parse(await file('n8n/gumroad_airtable_self_healing.workflow.json'));
  const nodes = new Map(workflow.nodes.map((node) => [node.name, node]));
  assert.equal(nodes.size, workflow.nodes.length);
  for (const [source, outputs] of Object.entries(workflow.connections)) {
    assert.ok(nodes.has(source));
    for (const { node } of outputs.main.flat()) assert.ok(nodes.has(node));
  }
  for (const { parameters } of nodes.values()) {
    if (parameters.jsCode) assert.doesNotThrow(() => new asyncFunction(parameters.jsCode));
  }

  assert.equal(nodes.get('Gumroad Ping').parameters.httpMethod, 'POST');
  assert.equal(nodes.get('Gumroad Ping').parameters.responseMode, 'onReceived');
  assert.equal(nodes.get('Read Gumroad Sales').parameters.genericAuthType, 'httpQueryAuth');
  assert.equal(nodes.get('Upsert Airtable Sales').parameters.genericAuthType, 'httpHeaderAuth');
  assert.equal(workflow.connections['Has Next Gumroad Page'].main[0][0].node, 'Prepare Gumroad Page Request');
  assert.equal(workflow.connections['Has Next Gumroad Page'].main[1][0].node, 'Finish Successful Run');
});

test('n8n cursor advances after write confirmation and tolerates an empty intermediate page', async () => {
  const { nodes } = JSON.parse(await file('n8n/gumroad_airtable_self_healing.workflow.json'));
  const code = Object.fromEntries(nodes.filter((node) => node.parameters.jsCode)
    .map((node) => [node.name, new asyncFunction('$input', '$', '$getWorkflowStaticData', node.parameters.jsCode)]));
  const state = { gumroadReconciledAt: '2025-03-01T14:27:00.000Z' };
  const pageResult = (name, items, linked = {}) => code[name](
    { first: () => items[0], all: () => items },
    (key) => ({ itemMatching: (index) => linked[key][index] }),
    () => state,
  );
  const [scan] = await pageResult('Start Incremental Scan', []);
  assert.equal(scan.json.page.after, '2025-02-27');
  scan.json.page.startedAt = Date.parse('2025-03-02T14:27:00.000Z');

  const pages = [
    { success: true, sales: Array.from({ length: 11 }, (_, i) => ({ id: `sale-${i}`, price: i })),
      next_page_url: '/v2/sales?page_key=a%2Bb%3D' },
    { success: true, sales: [], next_page_key: 'last' },
    { success: true, sales: [{ id: 'sale-2', refunded: true }] },
  ];
  const expectedQueries = ['?after=2025-02-27', '?after=2025-02-27&page_key=a%2Bb%3D',
    '?after=2025-02-27&page_key=last'];
  let cursor = scan;
  for (const [i, page] of pages.entries()) {
    const request = await pageResult('Prepare Gumroad Page Request', [cursor]);
    assert.equal(request[0].json.query, expectedQueries[i]);
    const batches = await pageResult('Normalize and Batch', [{ json: page }], { 'Prepare Gumroad Page Request': request });
    assert.deepEqual(batches.map((batch) => batch.json.records.length), [[10, 1], [0], [1]][i]);
    const confirmations = batches.map((batch) => ({ json: { records: batch.json.records } }));
    if (i === 0) {
      await assert.rejects(pageResult('Advance Page Cursor', [{ json: { records: [] } }], { 'Normalize and Batch': batches }),
        /Airtable did not confirm/);
      assert.equal(state.gumroadReconciledAt, '2025-03-01T14:27:00.000Z');
    }
    [cursor] = await pageResult('Advance Page Cursor', confirmations, { 'Normalize and Batch': batches });
    assert.equal(cursor.json.hasMore, i < 2);
  }
  const [finished] = await pageResult('Finish Successful Run', [cursor]);
  assert.deepEqual(finished.json, { source: 'incremental', pagesFetched: 3, rowsUpserted: 12 });
  assert.equal(state.gumroadReconciledAt, '2025-03-02T14:27:00.000Z');
});
