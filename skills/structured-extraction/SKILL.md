---
name: structured-extraction
description: Extract structured data (JSON) from unstructured text such as invoices, emails, logs, contracts or web pages, following a schema and reporting missing or ambiguous fields explicitly. Use when asked to pull fields, entities or tables out of documents.
tags: [data, extraction, json]
version: "1.0"
---
# Structured extraction

1. **Fix the schema first.** If the user gave none, propose one (field name, type,
   required?, example) and use it consistently. Common schemas are in
   `references/schemas.md`.
2. **Extract literally.** Copy values as they appear; normalize only what the schema
   says (dates → ISO 8601, amounts → number + currency code, names → as written).
3. **Never invent values.** Missing → `null` and list the field under `missing`.
   Ambiguous → pick the best candidate and list alternatives under `ambiguities`.
4. **Keep provenance** for important fields: the short source snippet it came from.
5. **Validate** before answering: required fields present, types right, totals add up
   (line items vs. total), dates plausible.

Output envelope:

```json
{
  "data": { "...": "fields per schema" },
  "missing": ["field_name"],
  "ambiguities": [{ "field": "due_date", "candidates": ["2026-01-05", "2026-01-15"], "reason": "two dates labelled due" }],
  "provenance": { "total": "TOTAL DUE: $1,284.00" }
}
```

For many documents, process them in batches and emit one JSON object per line
(JSONL) so partial results survive interruptions.
