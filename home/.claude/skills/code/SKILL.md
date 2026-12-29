---
name: code
description: "Snippet (append): Single-object args, hard-coding etc."
disable-model-invocation: true
---

# Code Style

Code will not be accepted that does not stick to the following guide.

## Single-Object Arguments

Prefer single-object arguments for functions. Avoid positional args as they are less maintainable and less explicit. Instead of

```ts
function divide(arg1: number, arg2: number) { 
  // ...
}

divide(1,3)
```

Prefer function signatures and usage more similar to:

```ts
function divide({ numerator, denominator }: {numerator: number, denominator: number}) { 
  // ...
}
divide({ numerator: 1, denominator: 3 })
```

We want readable, maintainable, and explicit code, and this second example is much more readable and explicit in its usage.

Make sure that ALL functions that we own (INCLUDING those with only one arg) use single-object args with explicit, named properties.

## Hard-Coded Values

ALWAYS avoid hard-coding values, even in tests. If you find hard-coded strings repeated, ALWAYS convert them to derived values or to constants that can be re-used.

In tests, importing an owned constant or error as the expected value is fine; calculating the expected value with the code under test is not (see `testchanges.md`).


For example:

```ts
// module.ts
function doSomething(){

  if (something){
    return 'This expected string'
  }

  if (another || something){
    return 'this expected string'
  }

  return 'Another expected string'
}

// module.test.ts
it('does something', () => {
  // ...
  expect(result).toEqual('This expected string')
})
it('does something else', () => {
  // ...
  expect(result).toEqual('Another expected string')
})
```

ALWAYS convert hard-coded values to derived values:

```ts
// module.ts
import { errors } from './errors.ts'

export RESULTS = { 
  successMessage: 'This expected string',
} as const;

function doSomething(){

  if (something){
    return RESULTS.successMessage;
  }

  if (another || something){
    return RESULTS.successMessage;
  }

  return errors.somethingElse
}

// module.test.ts
import { RESULTS } from './module'
import { errors } from './errors'
it('does something', () => {
  // ...
  expect(result).toEqual(RESULTS.successMessage)
})
it('does something else', () => {
  // ...
  expect(result).toEqual(errors.somethingElse)
})
```

## Re-use And Derive

Do not write custom code when other code can simply be re-used or slightly modified. Keep logic centralized and shared when possible.

Derive related shapes from one owner and keep them in sync with `satisfies`:

```ts
export const METRIC_NAMES = ["latency", "errors"] as const;
type MetricName = (typeof METRIC_NAMES)[number];

export const METRIC_LABELS = {
  latency: "Latency (ms)",
  errors: "Error count",
} as const satisfies Record<MetricName, string>;
```

## Prefer Hard-Failures over silent fallthrough

Do NOT let implicit fall-throughs or silent failures occur. All of these sort of patterns are red flags:

```ts
// Continuing is usually a bad sign unless somehow necessary in that exact case
if (!whatWeExpect) continue

// Returning empty is often a sign that somethig is wrong and should be explicityly thrown and handled by the caller
if (caseWeHandle){
   return data
}
return []

// ALWAYS throw errors instead of silent recovery
const res = await fetch()

// Do this (conceptually)
if (!res.ok){
  // Throw the right error!
  switch(res.statusCode){
     case(400):
       throw new BadRequestError()
     case(404):
       throw new NotFoundError()
     default:
       throw new InternalError()
  }
}

// NOT this
if (!res.ok) return

```
