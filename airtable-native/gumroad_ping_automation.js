/*
 * Airtable automation action: Run a script.
 * Inputs: payload (webhook body), optional tableName (defaults to Sales),
 * and optional eventType (for endpoints dedicated to a Gumroad event).
 * Secret: airtableToken, with data.records:write access to this base.
 */

/* BEGIN SHARED SYNC CORE */
function parseGumroadBody(body) {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  if (typeof body !== 'string') throw new Error('Expected a Gumroad sale object or webhook body.');

  const value = body.trim();
  if (value.startsWith('{')) {
    try {
      return JSON.parse(value);
    } catch {
      throw new Error('The Gumroad webhook body is invalid JSON.');
    }
  }
  if (!value.includes('=')) throw new Error('The Gumroad webhook body must be JSON or form data.');

  const params = Object.create(null);
  const decode = (part) => decodeURIComponent(part.replace(/\+/g, ' '));
  try {
    for (const pair of value.split('&')) {
      if (!pair) continue;
      const separator = pair.indexOf('=');
      const key = decode(separator < 0 ? pair : pair.slice(0, separator));
      const entry = decode(separator < 0 ? '' : pair.slice(separator + 1));
      if (!key) continue;
      if (Object.prototype.hasOwnProperty.call(params, key)) params[key] = [].concat(params[key], entry);
      else params[key] = entry;
    }
  } catch {
    throw new Error('The Gumroad webhook body is invalid form data.');
  }
  return params;
}

function firstValue(...values) {
  return values.find((value) => value != null && value !== '');
}

function nonemptyText(value) {
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function gumroadBoolean(value) {
  const string = typeof value === 'string' ? value.trim() : '';
  if (value === true || value === 1 || /^(true|1)$/i.test(string)) return true;
  if (value === false || value === 0 || /^(false|0)$/i.test(string)) return false;
  return undefined;
}

function canonicalJSON(value) {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
  });
}

function structuredText(sale, ...names) {
  for (const name of names) {
    const value = sale[name];
    if (value != null && value !== '') {
      if (typeof value !== 'string') return canonicalJSON(value);
      try {
        return canonicalJSON(JSON.parse(value));
      } catch {
        return value;
      }
    }

    // Some form parsers leave bracket notation in field names.
    const nested = Object.create(null);
    for (const key of Object.keys(sale)) {
      if (!key.startsWith(`${name}[`)) continue;
      const brackets = key.slice(name.length);
      if (!/^(?:\[[^\[\]]*\])+$/.test(brackets)) continue;
      const path = Array.from(brackets.matchAll(/\[([^\[\]]*)\]/g), (match) => match[1]);
      const list = path[path.length - 1] === '';
      if (list) path.pop();
      if (path.length === 0) return canonicalJSON([].concat(sale[key]));
      if (path.includes('')) continue;

      const leaf = path.pop();
      let parent = nested;
      for (const part of path) {
        if (!parent[part] || Object.getPrototypeOf(parent[part]) !== null) {
          parent[part] = Object.create(null);
        }
        parent = parent[part];
      }
      parent[leaf] = list ? [].concat(sale[key]) : sale[key];
    }
    if (Object.keys(nested).length > 0) return canonicalJSON(nested);
  }
  return undefined;
}

function normalizeSale(payload, { source = 'ping', eventType } = {}) {
  const body = parseGumroadBody(payload);
  const event = source === 'api' ? 'sale' : (
    firstValue(eventType, body.resource_name, body.event_type, body.event) ?? 'sale'
  ).toString().trim().toLowerCase().replace(/-/g, '_');
  const nestedSale = body.sale;
  const sale = source === 'ping' && nestedSale && typeof nestedSale === 'object' && !Array.isArray(nestedSale)
    ? { ...body, ...nestedSale, sale_id: firstValue(body.sale_id, nestedSale.sale_id, nestedSale.id) }
    : body;
  const saleEvents = ['sale', 'purchase'];
  const refundEvents = ['refund', 'refunded', 'full_refund'];
  const partialEvents = ['partial_refund', 'partially_refunded'];
  const disputeEvents = ['dispute', 'disputed'];
  const winEvents = ['dispute_won'];
  const chargebackEvents = ['chargeback', 'charged_back'];
  const isSale = saleEvents.includes(event);
  const isRefund = refundEvents.includes(event);
  const isPartial = partialEvents.includes(event);
  const isDispute = disputeEvents.includes(event);
  const isWin = winEvents.includes(event);
  const isChargeback = chargebackEvents.includes(event);
  if (!(isSale || isRefund || isPartial || isDispute || isWin || isChargeback)) return null;

  // On state events, id can identify the event instead of the underlying sale.
  const saleId = nonemptyText(sale.sale_id) ?? (isSale ? nonemptyText(sale.id) : undefined);
  if (!saleId) throw new Error('Gumroad payload is missing a sale identifier.');
  const fields = { 'Sale ID': saleId };

  const email = nonemptyText(firstValue(sale.email, sale.purchase_email, sale.buyer_email));
  const productId = nonemptyText(sale.product_id);
  const currency = nonemptyText(sale.currency);
  if (email) fields['Buyer Email'] = email;
  if (productId) fields['Product ID'] = productId;
  if (currency) {
    if (!/^[a-z]{3}$/i.test(currency)) throw new Error('Gumroad sale has an invalid currency code.');
    fields.Currency = currency.toUpperCase();
  }

  // A generic event timestamp or amount can belong to the refund or dispute.
  const timestamp = firstValue(sale.sale_timestamp, isSale ? firstValue(sale.created_at, sale.timestamp) : undefined);
  if (timestamp !== undefined) {
    const date = typeof timestamp === 'string' ? timestamp.trim()
      .replace(/ UTC$/i, 'Z').replace(' ', 'T').replace(/ (?=[+-]\d{2})/, '') : '';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(date) ||
        !Number.isFinite(Date.parse(date))) throw new Error('Gumroad sale timestamp must include a time zone.');
    fields['Sale Time'] = new Date(date).toISOString();
  }

  const cents = firstValue(sale.sale_price, isSale ? firstValue(sale.price, sale.price_cents, sale.amount_cents) : undefined);
  if (cents !== undefined) {
    const integer = typeof cents === 'string' && /^\d+$/.test(cents.trim()) ? Number(cents) : cents;
    if (!Number.isSafeInteger(integer) || integer < 0) throw new Error('Gumroad sale price must be an integer in cents.');
    fields.Amount = integer / 100;
  }

  const variants = structuredText(sale, 'variants', 'variants_and_quantity', 'variant');
  const customFields = structuredText(sale, 'custom_fields');
  if (variants !== undefined) fields.Variants = variants;
  if (customFields !== undefined) fields['Custom Fields'] = customFields;

  const refunded = gumroadBoolean(sale.refunded);
  const partial = isPartial || gumroadBoolean(sale.partially_refunded) === true;
  if (refunded === true || (isRefund && refunded === undefined && !partial)) fields.Refunded = true;
  if (partial) fields['Partially Refunded'] = true;
  if (isDispute || gumroadBoolean(sale.disputed)) fields.Disputed = true;
  if (isWin || gumroadBoolean(sale.dispute_won)) fields['Dispute Won'] = true;
  if (isChargeback || [sale.chargedback, sale.chargebacked, sale.charged_back].some((flag) => gumroadBoolean(flag))) {
    fields['Charged Back'] = true;
  }

  return fields;
}

function deduplicateSaleRecords(records) {
  const bySaleId = new Map();
  for (const { fields } of records) {
    const saleId = fields['Sale ID'];
    bySaleId.set(saleId, { ...bySaleId.get(saleId), ...fields });
  }
  return [...bySaleId.values()].map((fields) => ({ fields }));
}
/* END SHARED SYNC CORE */

const inputFields = [
  'sale_id', 'id', 'sale', 'resource_name', 'event_type', 'event', 'email', 'purchase_email', 'buyer_email',
  'sale_timestamp', 'timestamp', 'created_at', 'price', 'sale_price', 'price_cents', 'amount_cents', 'currency',
  'product_id', 'variants', 'variant', 'variants_and_quantity', 'custom_fields',
  'refunded', 'partially_refunded', 'disputed', 'dispute_won', 'chargedback', 'chargebacked', 'charged_back',
];

function readWebhookPayload(config) {
  if (config.payload != null && config.payload !== '') return config.payload;
  return Object.fromEntries(inputFields
    .filter((key) => config[key] != null && config[key] !== '')
    .map((key) => [key, config[key]]));
}

async function runAutomation() {
  const config = input.config();
  const payload = readWebhookPayload(config);
  const fields = normalizeSale(payload, { source: 'ping', eventType: config.eventType });
  if (fields == null) {
    output.set('result', 'ignored');
    return;
  }

  const token = input.secret?.airtableToken;
  if (!token) throw new Error('Configure the airtableToken automation secret.');

  const table = base.getTable(config.tableName || 'Sales');
  const endpoint = `https://api.airtable.com/v0/${base.id}/${table.id}`;
  const response = await fetch(endpoint, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      performUpsert: { fieldsToMergeOn: ['Sale ID'] },
      records: [{ fields }],
    }),
  });

  if (!response.ok) {
    if (response.status === 429) {
      throw new Error('Airtable rate limit reached (HTTP 429). Run Sales API reconciliation to recover this event.');
    }
    throw new Error(`Airtable upsert failed (HTTP ${response.status}). Check automation settings and run history.`);
  }

  output.set('result', 'upserted');
}

await runAutomation();
