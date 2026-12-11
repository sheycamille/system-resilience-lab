# System Resilience & Quality Architecture Lab

> **Principal Quality Architect & Platform Reliability Engineer (SDET / SRE)** | Specializing in Shift-Left Test Automation, Consumer-Driven Contract Testing, Chaos Engineering, AI Observability, and CI/CD Quality Gates.

## 🌟 Executive Overview
Modern tech teams often struggle with **silent API changes**, **late-stage bugs**, and **production blind spots**. Waiting until the end of development to test software is too slow and expensive.

This repository is a public engineering portfolio showing how to catch bugs early. It contains production-ready tools and frameworks designed to:

- **Stop Bad Code Early:** Block broken API changes inside Pull Requests before they reach staging or production.
- **Test System Resilience:** Simulate real-world network issues (like latency, packet loss, and server errors) to ensure apps fail gracefully.
- **Speed Up Troubleshooting:** Use modern telemetry and AI tools to find the root cause of production incidents instantly.
- **Automate Releases:** Replace manual guesswork with automated quality gates that decide if code is ready to ship.

## 🧪 Labs

Each lab is a minimal, runnable reproduction of a real-world failure mode plus the QA guardrail that prevents it.

| Lab | Name | What it demonstrates |
|-----|------|----------------------|
| `01-shift-left-contract-framework` | Shift-Left Contract Framework | Consumer-driven OpenAPI contract tests and a chaos proxy middleware that break the build on schema drift and resilience failures before merge. |
| `02-rollout-scope-guardrail` | Rollout Scope Guardrail & Load Amplification | How a feature-flag scope leak amplifies load onto shared workers, and how policy guardrails + concurrency bulkheads contain the blast radius in CI. |
| `03-latency-budget-guardrail` | Latency Budget & Graceful Degradation | A Stripe-style gray failure: a slow dependency stalls checkouts and triggers a retry storm while error rates stay green. A CI-enforced latency budget plus backpressure and a `payment pending` fallback keeps the system useful. |

Each lab folder contains its own `README.md`, tests, and a `npm test` command to run the reproduction locally.
