# Use one Claude bridge plugin classifier

**Complexity:** Low–medium. This companion plan implements in
`pi-claude/extensions/components.ts`; prioritize it the next time plugin
approval changes.

1. Pin approval and diagnostic agreement through bridge tests: valid mixed
   inventories pass, duplicate approved records get a duplicate reason, and
   forged sources or extra fields fail approval.
2. Classify each record once and derive both the allow decision and bounded
   diagnostic from that result. Preserve exact schema matching and existing
   safe output; do not change plugin, tool, or subagent authority.
3. If it reduces repetition, generate duplicate and forged fixture variants
   from known identities. Keep independent negative controls and explicit
   expected outcomes so tests don't inherit the classifier's assumptions.
