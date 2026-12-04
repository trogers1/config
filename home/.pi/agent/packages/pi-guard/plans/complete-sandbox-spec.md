# Assemble the complete sandbox spec in one place

**Complexity:** Medium–high. Defer until another runtime capability needs the same
assembly. [Git runtime discovery](git-capabilities-and-repository-scope.md#phased-implementation-plan)
owns discovering grants; this plan covers assembling already-resolved grants.

1. Trace grant eligibility before and after ASK, translation, cache identity and
   backend preparation. Pin the current behavior before moving code.
2. Give `modules/sandbox.lib/translate.ts` the resolved, eligible requirements
   from `index.ts` and return a complete spec. For Xcode, check that exact Mach
   services and Darwin temp-cache paths arrive together, never before the
   applicable approval. If useful, make `allowMachLookup` explicit with an empty
   default rather than repeating fallbacks.
3. Verify disabled/enabled requirements, network deny/allow, cache separation,
   and that unrelated HOME and signing paths stay outside the grants. Use the
   existing read-only Seatbelt checks; no real builds or simulator mutations.
