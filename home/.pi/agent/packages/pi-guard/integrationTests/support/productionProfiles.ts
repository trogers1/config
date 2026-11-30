import path from "node:path";

/** Committed copy of the repository profiles these tests exercise. */
export const productionProfileFixturePath = path.resolve(
  import.meta.dirname,
  "../fixtures/production-profiles.jsonc",
);

/** The repository's own profiles file, compared only on request. */
export const repositoryProfilesPath = path.resolve(
  import.meta.dirname,
  "../../../../pi-guard/profiles.jsonc",
);
