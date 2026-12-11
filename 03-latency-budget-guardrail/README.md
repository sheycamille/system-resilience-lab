# Latency Budget & Graceful Degradation Guardrail Lab

A lightweight, runnable QA lab reproducing a Stripe-style **gray failure**: a downstream dependency slows down, clients retry, retry traffic amplifies load, and uptime/error-rate dashboards stay green while latency SLOs bleed and checkouts stall.

> **Source incident:** [The Stripe Latency Post-Mortem Every Engineer Should Read Before Launching Their API](https://medium.com/@warstories/the-stripe-latency-post-mortem-every-engineer-should-read-before-launching-their-api-6514411772f8) (Eunice, Oct 2025). In March 2022, Stripe's API median latency rose from 120 ms to over 3 seconds (p95 past 4 seconds) for roughly three hours. Payments still processed, but slowly enough to stall checkouts, trigger duplicate transactions, and frustrate users across thousands of businesses. Error rates stayed under 1 %, so traditional uptime monitors read green — a classic gray failure detected only by latency histograms.

> **Scope & honesty note:** This is a self-contained **simulated model and automated test suite**, not a replay of the live Stripe outage. It uses an in-process virtual clock with zero external dependencies so it runs in CI in seconds.

## Business & QA Breakdown

| | |
|---|---|
| **What broke for the business** | Customers hit slow or hanging checkouts; clients retried slow payments, creating duplicate attempts; thousands of dependent businesses (Shopify stores, SaaS billing, mobile apps) experienced degraded payments while error-rate dashboards falsely read healthy. |
| **The missed QA guardrail** | No latency budget enforced as a first-class signal in CI, and no latency-aware backpressure / graceful "payment pending" fallback. A test that fails when p95 latency exceeds a budget under retry load catches this before customers feel it. |

## How the Lab Prevents This Failure Mode

1. **Simulated payment service (`src/core/payment-service.ts`)**
   - Models a metadata/ledger dependency that can be `healthy` (120 ms) or `degraded` (3000 ms).
   - Clients retry a timed-out first attempt (deterministic, no `Math.random` so tests are stable).
   - Optionally applies latency-aware backpressure: once rolling p95 crosses the budget, new requests get a fast `202 payment_pending` instead of queueing/retrying on the overloaded dependency.
2. **Three test scenarios (`tests/latency-budget.test.ts`)**
   - Healthy baseline: fast, zero retries, within budget.
   - Unguarded (reproduces the incident): degraded dependency + naive retries → p95 breaches budget, every payment retried once (duplicate load), error rate still 0 %.
   - Guarded (the fix): same slow dependency, but backpressure + pending fallback → p95 within budget, zero 5xx, graceful pending fallback used.
3. **Automated CI gate (`.github/workflows/ci.yml`)**
   - Runs TypeScript typechecking and the latency-budget test suite on every pull request.

## Project Structure

```text
├── .github/workflows/ci.yml    # CI: lint + tests on push/PR
├── metadata.json               # Lab metadata
├── package.json                # test / lint / ci:verify scripts (tsx + node:test)
├── tsconfig.json
├── README.md                   # this file
├── src/core/
│   ├── types.ts                # Domain types for dependency, retry, backpressure, responses
│   └── payment-service.ts      # Simulated payment API + latency backpressure
└── tests/
    └── latency-budget.test.ts  # Healthy / unguarded-breach / guarded-pass scenarios
```

## Running Locally (Under 2 Minutes)

Prerequisites: **Node.js 20+** (tested on Node 22/24). No external database, browser, or Docker required.

```bash
# 1. Install dependencies
npm install

# 2. Run the latency-budget test suite (healthy baseline vs. incident replay vs. guardrail)
npm test

# 3. Full local CI verification (typecheck + tests)
npm run ci:verify
```

Expected output (abbreviated):

```
✔ PASS healthy baseline stays well under the latency budget with no retries
✖ FAIL unguarded retry storm breaches the latency budget while error rate stays green   <-- demonstrates the bug
✔ PASS latency-aware backpressure + pending fallback stays within budget with zero 5xx   <-- guardrail holds
```

The "unguarded" test asserts the bug happens (breached budget, retries fired); the "guarded" test asserts the QA guardrail prevents it.

## QA Takeaway

Uptime and error rate are not enough. A dependency can be "up" and still destroy the customer experience through latency. This lab shows two concrete, automatable controls:

1. **Track latency as a first-class signal** — enforce a p95/p95 latency budget in CI so regressions block merges before users see slow checkouts.
2. **Degrade gracefully instead of retrying blindly** — a fast `payment pending` beats a slow timeout or a retry storm that amplifies load on an already-struggling dependency.

> "Most teams design for the day the API goes down, not for the day it just gets slow. That's the harder day to diagnose." — lesson from the incident.
