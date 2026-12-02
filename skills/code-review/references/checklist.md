# Extended review checklist

## General
- [ ] Every new branch/condition has a test or an obvious reason not to.
- [ ] Errors are propagated or handled deliberately (no empty catch blocks).
- [ ] Inputs crossing a trust boundary are validated (type, range, size).
- [ ] No secrets, tokens or personal data in code, logs, fixtures or error messages.
- [ ] Concurrency: shared state is protected; async work is awaited; timeouts exist.
- [ ] Resource cleanup on every path (files, sockets, timers, subscriptions).

## TypeScript / JavaScript
- [ ] No `any` leaking through public types; `unknown` narrowed before use.
- [ ] `await` inside loops is intentional (otherwise `Promise.all` with a limit).
- [ ] Equality: `===` except for deliberate `== null`.
- [ ] Dates: UTC vs local made explicit; no `new Date(string)` on non-ISO input.
- [ ] Paths from users are resolved and confined (`path.resolve` + `relative` check).

## Python
- [ ] Mutable default arguments avoided.
- [ ] Context managers for files/locks; `except Exception` not hiding bugs.
- [ ] Subprocess calls use argument lists, never `shell=True` with user input.

## SQL / data
- [ ] Parameterized queries only.
- [ ] Migrations are reversible or explicitly one-way; large backfills batched.
- [ ] Indexes exist for new query patterns.

## Web
- [ ] Output encoding for HTML; CSRF protection on state-changing endpoints.
- [ ] AuthZ checked on the server for every object access (IDOR).
- [ ] CORS not widened to `*` with credentials.
