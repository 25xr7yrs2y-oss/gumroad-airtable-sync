import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { deduplicateSaleRecords, normalizeSale } from '../lib/sync-core.mjs';

const gumroadSalesEndpoint = new URL('https://api.gumroad.com/v2/sales');
const airtableBatchSize = 10;
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);

function requiredValue(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} is required.`);
  }
  return value.trim();
}

function validDate(value, name) {
  if (value === undefined) return;

  const parsed = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`${name} must be a valid date in YYYY-MM-DD format.`);
  }
}

function retryAfterMilliseconds(header, now) {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;

  const absoluteTime = Date.parse(header);
  return Number.isFinite(absoluteTime) ? Math.max(0, absoluteTime - now()) : 0;
}

// Used only for GET requests and Airtable PATCH requests that merge on Sale ID.
export async function retryingFetch(url, options, {
  fetchImpl = globalThis.fetch,
  sleep = delay,
  now = Date.now,
  service = 'HTTP',
  maxRetries = 4,
  initialDelayMs = 1000,
  minimumRateLimitDelayMs = 0,
} = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        ...options,
      });
    } catch {
      if (attempt === maxRetries) {
        throw new Error(`${service} could not be reached after ${attempt + 1} attempt(s).`);
      }
    }

    if (response?.ok) return response;

    const retryAfter = retryAfterMilliseconds(response?.headers?.get('retry-after'), now);
    await response?.body?.cancel().catch(() => {});
    if (response && (!transientStatuses.has(response.status) || attempt === maxRetries)) {
      throw new Error(`${service} request failed (HTTP ${response.status}).`);
    }

    const rateLimitDelay = response?.status === 429 ? minimumRateLimitDelayMs : 0;
    await sleep(Math.max(initialDelayMs * 2 ** attempt, retryAfter, rateLimitDelay));
  }
}

async function responseJson(response, service) {
  try {
    return await response.json();
  } catch {
    throw new Error(`${service} returned invalid JSON.`);
  }
}

function nextPageKey(page) {
  if (page.next_page_url != null && page.next_page_url !== '') {
    let next;
    try {
      if (typeof page.next_page_url !== 'string') throw new TypeError();
      next = new URL(page.next_page_url, gumroadSalesEndpoint);
    } catch {
      throw new Error('Gumroad returned a malformed next_page_url.');
    }

    const keys = next.searchParams.getAll('page_key');
    if (next.origin !== gumroadSalesEndpoint.origin || next.pathname !== gumroadSalesEndpoint.pathname ||
        next.username || next.password || keys.length !== 1 || !keys[0].trim()) {
      throw new Error('Gumroad returned an invalid sales pagination link.');
    }
    return keys[0];
  }

  const key = page.next_page_key;
  if (key == null || key === '') return null;
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error('Gumroad returned a malformed next_page_key.');
  }
  return key;
}

export async function* iterateSalesPages({ accessToken, after, before, fetchImpl, sleep, retryOptions }) {
  const token = requiredValue(accessToken, 'GUMROAD_ACCESS_TOKEN');
  validDate(after, '--after');
  validDate(before, '--before');
  if (after && before && after > before) {
    throw new Error('--after must be on or before --before.');
  }

  const seenKeys = new Set();
  let pageKey = null;
  do {
    const url = new URL(gumroadSalesEndpoint);
    url.searchParams.set('access_token', token);
    if (after) url.searchParams.set('after', after);
    if (before) url.searchParams.set('before', before);
    if (pageKey) url.searchParams.set('page_key', pageKey);

    const response = await retryingFetch(url, { headers: { Accept: 'application/json' } }, {
      ...retryOptions, fetchImpl, sleep, service: 'Gumroad',
    });
    const page = await responseJson(response, 'Gumroad');
    if (page?.success !== true || !Array.isArray(page.sales)) {
      throw new Error('Gumroad did not return a successful sales page.');
    }

    pageKey = nextPageKey(page);
    if (pageKey !== null) {
      if (seenKeys.has(pageKey)) throw new Error('Gumroad repeated a sales page_key.');
      seenKeys.add(pageKey);
    }

    yield page.sales;
  } while (pageKey !== null);
}

export async function backfillSales({
  gumroadToken,
  airtableToken,
  baseId,
  table = 'Sales',
  after,
  before,
  dryRun = false,
  fetchImpl = globalThis.fetch,
  sleep = delay,
  retryOptions,
  airtableIntervalMs = 225,
}) {
  const result = { pages: 0, salesRead: 0, recordsPrepared: 0, recordsUpserted: 0, dryRun };
  const airtableUrl = dryRun ? null : new URL(
    `https://api.airtable.com/v0/${encodeURIComponent(requiredValue(baseId, 'AIRTABLE_BASE_ID'))}/` +
    encodeURIComponent(requiredValue(table, 'AIRTABLE_TABLE_NAME')),
  );
  const airtableBearer = dryRun ? null : requiredValue(airtableToken, 'AIRTABLE_PAT');

  for await (const sales of iterateSalesPages({ accessToken: gumroadToken, after, before, fetchImpl, sleep, retryOptions })) {
    result.pages += 1;
    result.salesRead += sales.length;

    const records = deduplicateSaleRecords(sales.map((sale) => ({
      fields: normalizeSale(sale, { source: 'api' }),
    })));
    result.recordsPrepared += records.length;
    if (dryRun) continue;

    for (let offset = 0; offset < records.length; offset += airtableBatchSize) {
      const batch = records.slice(offset, offset + airtableBatchSize);
      if (result.recordsUpserted > 0 && airtableIntervalMs > 0) await sleep(airtableIntervalMs);

      const response = await retryingFetch(airtableUrl, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${airtableBearer}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          performUpsert: { fieldsToMergeOn: ['Sale ID'] },
          records: batch,
        }),
      }, {
        minimumRateLimitDelayMs: 30_000, ...retryOptions, fetchImpl, sleep, service: 'Airtable',
      });

      const update = await responseJson(response, 'Airtable');
      if (!Array.isArray(update?.records) || update.records.length !== batch.length) {
        throw new Error('Airtable did not confirm every record in a batch.');
      }
      result.recordsUpserted += batch.length;
    }
  }

  return result;
}

const usage = `Usage: node airtable-native/backfill_sales_api.mjs [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--dry-run]

Omit the dates to reconcile all sales. --dry-run reads and normalizes Gumroad
sales without writing to Airtable.

Environment
  GUMROAD_ACCESS_TOKEN  Gumroad token with view_sales scope
  AIRTABLE_PAT          Airtable personal access token with data.records:write
  AIRTABLE_BASE_ID      Airtable base ID
  AIRTABLE_TABLE_NAME   Table name or ID (defaults to Sales)
`;

async function main(args, env) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        help: { type: 'boolean', short: 'h' },
        after: { type: 'string' },
        before: { type: 'string' },
        'dry-run': { type: 'boolean' },
      },
    }));
  } catch {
    throw new Error('Invalid arguments. Run with --help for usage.');
  }

  if (values.help) {
    process.stdout.write(usage);
    return;
  }

  const result = await backfillSales({
    gumroadToken: env.GUMROAD_ACCESS_TOKEN,
    airtableToken: env.AIRTABLE_PAT,
    baseId: env.AIRTABLE_BASE_ID,
    table: env.AIRTABLE_TABLE_NAME,
    after: values.after,
    before: values.before,
    dryRun: values['dry-run'],
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`Backfill failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
