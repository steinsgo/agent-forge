# Common extraction schemas

## Invoice
| field | type | required | notes |
|-------|------|----------|-------|
| invoice_number | string | yes | as printed |
| issue_date | date (ISO) | yes | |
| due_date | date (ISO) | no | |
| vendor_name | string | yes | legal name if present |
| customer_name | string | no | |
| currency | ISO 4217 | yes | infer from symbol only if unambiguous |
| subtotal | number | no | |
| tax | number | no | |
| total | number | yes | must equal subtotal + tax when both present |
| line_items | array of {description, quantity, unit_price, amount} | no | |

## Email triage
| field | type | notes |
|-------|------|-------|
| sender | string | |
| intent | enum: question, request, complaint, info, spam | |
| urgency | enum: low, normal, high | high only with explicit deadline or outage |
| action_items | string[] | imperative phrases |
| deadline | date (ISO) or null | |

## Log incident
| field | type | notes |
|-------|------|-------|
| first_seen | datetime (ISO, UTC) | |
| service | string | |
| error_signature | string | normalized message without ids |
| count | integer | |
| sample_lines | string[] | at most 3 |
