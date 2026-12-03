---
name: tests
description: "Snippet (append): Behavioral tests, real dependencies first, and justified test doubles"
disable-model-invocation: true
---

# Testing Standards

## Observable behavior through the real entry point

Test through the public boundary callers actually use: HTTP endpoint, CLI, UI,
queue consumer, or package API. Exercise real wiring, identity, configuration,
transformations, and persistence together. Assert observable results, not private
function names, internal state, or collaborator call counts. A test should remain
useful after a full implementation rewrite that preserves the public contract.

Prefer complete behavioral flows over stitching together internal micro-tests
that assume the integration works. Focused lower-level tests are justified for
genuinely complex logic or important edge cases that cannot be exercised reliably
through the real boundary. They complement behavioral coverage, not replace it.

## Real dependencies first; test doubles require justification

Minimize assumed behavior. Use real implementations, actual request paths, and
isolated instances of real dependencies whenever feasible. Prefer seeded real
databases, locally running services, and representative sanitized data obtained
from real systems over hand-authored substitutes. Use real service calls in an
authorized test environment when feasible; do not stop at a simulated boundary
when the actual integration can be exercised safely.

Mocks, stubs, fakes, emulators, and HTTP interception tools such as MSW all
substitute assumptions for some real behavior. Moving a mock to the network
boundary, or calling it a fake, does not establish integration correctness.
Require a concrete reason for each substitution, such as safety, unavailable
infrastructure, cost, or an otherwise unreachable failure condition. Convenience
alone is not sufficient; replacing an internal mock with a fake is not an end goal.

When a substitute is necessary:

- Keep the substituted boundary as narrow as possible and retain the real code
  path on the application side.
- Explain why the real dependency cannot reasonably be used, what remains
  unverified, and how the substitute is checked against the actual dependency.
- Prefer representative captured data and provider-verified contracts to invented
  responses. State explicitly when fidelity has not been verified.
- Retain real-integration coverage where feasible. Do not describe tests against
  a substituted service as proof that the real integration works.

"Real" never authorizes production mutations, exposing sensitive data, or using
live credentials or services without permission. Use isolated test resources,
sanitized fixtures, and explicit authorization for external access. Do not make
routine verification depend on uncontrolled production state.

## Contract fidelity and independent expectations

Reuse canonical schemas to validate boundary context, configuration, and payloads
at runtime, failing clearly on invalid input. Validate fixtures against the same
declared contract instead of trusting casts or handwritten look-alike types.
Extend the existing schema owner when needed rather than defining a parallel one.

Schema validation establishes structure, not behavioral fidelity. A schema-valid
invented response can still disagree with the real service's semantics, errors,
authentication, or lifecycle. Verify those assumptions against the real dependency
where feasible and report remaining gaps honestly.

Derive supported inputs, policy, and contract values from their canonical
configuration, permissions, and definitions rather than duplicating them. Keep
expected outcomes independent of the implementation under test: do not compute
an expected result with the same logic being checked.

## Additional red flags

- Mock setups that reimplement the behavior supposedly under test.
- Tests of private helpers that can pass after production stops calling them.
- A shared mutable fixture that makes tests depend on execution order.
- Claims of integration coverage that omit which dependencies were substituted.
