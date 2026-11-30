/**
 * The name and message of the error an aborted signal carries, taken from
 * the runtime so expectations follow Node's wording.
 */
export const abortReason = (() => {
  const reason: unknown = AbortSignal.abort().reason;
  if (!(reason instanceof Error))
    throw new Error("An aborted signal carried no Error reason");
  return { name: reason.name, message: reason.message } as const;
})();
