# Gumroad → Airtable Sales Sync

Sync Gumroad purchases into one Airtable record per sale. Use the Airtable automation and a replayable backfill for the smallest setup, or import the n8n workflow for automatic reconciliation alongside real-time webhooks.

## Choose a setup

| | A · Airtable automation + Node CLI | B · n8n with scheduled recovery |
| --- | --- | --- |
| Real-time path | Gumroad Ping → Airtable webhook trigger → automation script | Gumroad Ping → n8n webhook → Airtable |
| Recovery | Run or schedule the Sales API CLI on an existing machine | Every 30 minutes, pull recent sales from the last successful reconciliation with a two-day overlap. Rescan all sales on Sundays at 03:15 UTC for older status changes. |
| Infrastructure | Airtable automation for live writes. Node 22+ for reconciliation. | A running n8n instance and Airtable. |

| Common failure | How this sync handles it |
| --- | --- |
| A webhook goes missing or a write fails | `/v2/sales` provides a replay path. In n8n the reconciliation checkpoint advances after the final page and all writes complete. |
| Integer prices and nested answers reach Airtable unchanged | The shared normalizer divides cents by 100, preserves zero, and serializes structured variants and answers as long text. |
| A retry inserts another row or a stale event clears a refund | All paths ask Airtable to upsert on `Sale ID`. State events send sparse patches, and old snapshots leave checked status fields intact. |

## Airtable schema

Create a `Sales` table with these exact field names. Use a single line text field as the primary field and name it `Sale ID`. Clean up duplicate sale IDs in an existing table before running the sync. Leave fields used for follow-up, such as owner and notes, outside the sync mapping.

| Field | Airtable type | Data |
| --- | --- | --- |
| `Sale ID` | Single line text | Gumroad Ping `sale_id` or Sales API `id`, used to match records |
| `Buyer Email` | Email | Buyer email when provided |
| `Sale Time` | Date with time enabled | Sale timestamp, normalized to UTC |
| `Amount` | Number, two decimal places | Sale price in major units. `2499` cents becomes `24.99`. |
| `Currency` | Single line text | Source currency, e.g. `USD`. Amounts stay in their original currency. |
| `Product ID` | Single line text | Gumroad product ID |
| `Variants` | Long text | Canonical JSON for structured selections, or the supplied text for legacy selections |
| `Custom Fields` | Long text | Canonical JSON for checkout answers, or the supplied text for legacy values |
| `Refunded` | Checkbox | A full refund was observed |
| `Partially Refunded` | Checkbox | A partial refund was reported explicitly |
| `Disputed` | Checkbox | A dispute was observed |
| `Dispute Won` | Checkbox | The seller won a dispute |
| `Charged Back` | Checkbox | A chargeback was observed |
| `Status` | Formula | Friendly status for filtering and follow-up |

```text
IF({Refunded}, "Refunded",
  IF({Charged Back}, "Charged Back",
    IF({Dispute Won}, "Dispute Won",
      IF({Disputed}, "Disputed",
        IF({Partially Refunded}, "Partially Refunded", "Paid")))))
```

The checkboxes record observed events. A dispute can remain checked after it is won, and the formula shows `Dispute Won`. If you deliberately reverse a status or reuse a sale ID during testing, review and clear outdated flags in Airtable. For sparse refund events, an explicit partial refund takes precedence over the default refund event mapping. Reconciliation can recover fields and status flags returned by the Sales API. Ping-only fields depend on delivery of the original event.

## Five-minute setup

Start with an empty test table and an Airtable personal access token with `data.records:write` limited to the target base. Create a Gumroad access token with `view_sales` for reconciliation.

### A · Airtable automation

1. Create an automation using **When webhook received**. Use the generated URL as the Gumroad Ping destination and make a test purchase. Continue once Airtable shows a sample request from Gumroad. The trigger must accept the sender's content type. Classic Gumroad Ping may arrive as URL-encoded form data. If Airtable rejects it before the script runs, use setup B for real-time delivery. The backfill below can still run independently on a schedule.
2. Add **Run a script** and paste [`gumroad_ping_automation.js`](airtable-native/gumroad_ping_automation.js). Add a secret named `airtableToken`. Map the trigger's body to the `payload` input. If the trigger exposes only individual tokens, name the script inputs after the raw keys, such as `sale_id`, `email`, `sale_timestamp`, `price`, `currency`, `product_id`, `variants`, and `custom_fields`. Set `tableName` if the table is named differently.
3. Enable the automation. Replay the test payload and confirm the same `Sale ID` is updated. Use the CLI to backfill all history. If you subscribe to separate refund or dispute resources and their body omits the event name, use a dedicated trigger with `eventType` set to `refund`, `dispute`, or `dispute_won` as appropriate and verify the sale identifier is present.

Set `GUMROAD_ACCESS_TOKEN`, `AIRTABLE_PAT`, `AIRTABLE_BASE_ID`, and optionally `AIRTABLE_TABLE_NAME` through your shell or scheduler's secret configuration. The table defaults to `Sales` and also accepts an Airtable table ID.

```sh
node airtable-native/backfill_sales_api.mjs --dry-run
node airtable-native/backfill_sales_api.mjs
node airtable-native/backfill_sales_api.mjs --after 2025-01-01 --before 2025-01-31
```

The dry run validates source data without Airtable credentials or writes. Both live modes copy the cursor into a new request to the fixed Gumroad endpoint and honor the date range throughout. The CLI retries transient failures with bounded exponential backoff, honors `Retry-After`, and waits at least 30 seconds on an Airtable 429. It upserts up to 10 records per Airtable REST request. The separate 50-record limit applies to Airtable scripting mutations. The script and CLI use the REST endpoint to match and write in one request.

### B · n8n workflow

1. Import [`gumroad_airtable_self_healing.workflow.json`](n8n/gumroad_airtable_self_healing.workflow.json) into a current n8n instance. In **Airtable Settings**, replace the base and table ID placeholders.
2. In **Read Gumroad Sales**, select a generic **Query Auth** credential with name `access_token` and your Gumroad access token as its value. In **Upsert Airtable Sales**, select a generic **Header Auth** credential named `Authorization` with value `Bearer YOUR_AIRTABLE_PAT`.
3. In **Gumroad Ping**, replace the default webhook path with a long random value. Publish or activate the workflow and register its production webhook URL with Gumroad. For optional separate event subscriptions, append `?event=refund`, `?event=dispute`, or `?event=dispute_won` as appropriate. Keep the URL private and rotate the path if it is exposed.
4. Verify a test sale appears once after replay, then run the CLI once to populate historical sales without waiting for the weekly run. Check that a sale omitted from the webhook path appears after scheduled reconciliation. Check n8n execution failures after changing credentials or the Airtable schema.

The webhook acknowledges receipt immediately. Any later write failure is recorded by n8n and the scheduled Sales API run can recover the affected sale. An initial incremental scan covers two days of overlap. The weekly scan also checks older purchases for changed status. Both paths use up to 10 records per write. Choose a scan cadence that fits your sales volume and Airtable API allowance. A 10,000-page limit stops a runaway scan with an execution error. Successful n8n executions are configured for no retention. Review failure retention and access to execution data because payloads can contain email addresses and checkout answers.

## Local checks

```sh
node --test
node scripts/embed-sync-core.mjs --check
```

Tests use synthetic sales and mocked APIs. After changing [`lib/sync-core.mjs`](lib/sync-core.mjs), run `node scripts/embed-sync-core.mjs` to update the standalone script and importable workflow. At rollout, verify a real test purchase through the chosen trigger and review the resulting Airtable record.
