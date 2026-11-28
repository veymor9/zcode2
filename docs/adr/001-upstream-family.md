# ADR-001 — Upstream family: Z.AI only, Anthropic as the client-facing protocol

Date: 2026-11-28. Status: accepted (PO decision, Q-1).

## Context

MASTER_PROMPT §1 describes "an Anthropic-protocol endpoint … that reaches Anthropic only
through a no-auth SOCKS5 egress", while §6.10 says to reuse the fork's existing login flow
and §0.2 defines "Anthropic API" loosely as "the remote model API". The checkout has **no
Anthropic upstream** (`docs/RECON.md` §4.6): its providers are Z.AI and BigModel, and
"Anthropic" is only the wire format it speaks. Two readings were possible: build a new
Anthropic-account upstream family, or keep Z.AI as the upstream.

## Decision

The gateway's **upstream is Z.AI**, serving **`glm-5.3-flash`**. Anthropic is the protocol
**only between CCD and the gateway**. Between the gateway and Z.AI the fork's original
protocol stays untouched: the existing request builder, identity/trace headers, signing,
plan routing and the (single) credential path. Model ids arriving from CCD (Claude-style)
are **aliased in config** to `glm-5.3-flash`.

Consequences:

- The multi-account store manages **Z.AI accounts**; per-account device ids replace the
  single `identity.deviceMid`.
- The SOCKS5 egress applies to **every** gateway-originated connection — Z.AI API, OAuth
  refresh, update checks — per R-06/§6.11.
- No Anthropic OAuth, no `api.anthropic.com` upstream, no Anthropic beta flags forwarded.
- `count_tokens`, `/v1/models` and the error envelope are implemented locally in the
  Anthropic schema (ADR-002).
- Upstream-side features that depend on Anthropic-specific behaviour (e.g. RQ-02's beta
  flags) apply only to the client-facing surface, not to the Z.AI request.

## Alternatives rejected

- **Anthropic consumer accounts**: requires a brand-new OAuth + upstream client, ToS risk,
  and would contradict the PO's stated product (Q-1).
- **Both with a switch**: deferred; the extension namespace (`src/ext/`) does not preclude a
  second upstream later, but it is out of scope for this run (R-05).

## References

- `docs/RECON.md` §4.6, `docs/GAPS.md` G0-4, PO answer to Q-1 (2026-11-28).
