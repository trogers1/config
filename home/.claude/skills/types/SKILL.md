---
name: types
description: "Snippet (append): Analyze the typesafety of the changes"
disable-model-invocation: true
---

BE EXTREMELY OPINIONATED about typesafety.

- Types are derived whenever possible. When two shapes differ but must stay in sync, connect them with `satisfies`; never keep a second hand-written list.
- A **cast** is anything that asserts a type the compiler did not prove:
  - `as` (except `as const`), `as unknown as`, and angle-bracket assertions;
  - non-null `!`, `any`, `@ts-ignore`/`@ts-expect-error`, and suppressing a type lint rule;
  - an explicit generic argument that sets a return type not connected to the input, such as `parseOrThrow<Foo>(schema, data)`, `JSON.parse(x) as Foo`, or `res.json<Foo>()`.
- The only allowed cast is inside one validator whose return type comes from the schema:

  ```ts
  function parseOrThrow<Schema extends TSchema>({
    schema,
    unverifiedData,
  }: {
    schema: Schema;
    unverifiedData: unknown;
  }): Static<Schema>
  ```

  Wrappers may translate the thrown error into a domain error. They may not re-type the result, take positional arguments, or return `undefined` on failure. Prefer type guards (TypeBox `Value.Check`) over casts.
- Unsafe casts are not approved: not in tests, not in scripts, not temporarily. They reduce the safety and maintainability of the whole system.
