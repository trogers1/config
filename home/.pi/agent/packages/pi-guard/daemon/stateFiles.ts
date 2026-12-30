import path from "node:path";
import { Type, type Static, type TSchema } from "typebox";
import { parseOrThrow } from "../modules/policyHelpers";
import { publishOrDiscard, stageFile, type StagedFile } from "./durableFiles";
import {
  PrivateFileError,
  readPrivateRegularFile,
  type PrivateFileProblem,
} from "./privateFile";
import { assertPrivateDirectory } from "./runDirectory";

// D22, D31: versioned authority state. A file holds `{ version, data }`.
// Reads fail closed: a file that is not a private regular file, is oversize,
// is malformed, or has a version this build does not know is an error the
// caller must handle, never an empty default. Writes validate first and are
// durable (`durableFiles.ts`).

const stateEnvelopeSchema = Type.Object(
  { version: Type.Integer({ minimum: 1 }), data: Type.Unknown() },
  { additionalProperties: false },
);

/** Why a state file was refused; stable enough for callers to switch on. */
export type StateFileProblem =
  | PrivateFileProblem
  | "malformed"
  | "invalid_data"
  | "future_version"
  | "unknown_version";

/** A state file cannot be trusted or written. */
export class StateFileError extends Error {
  readonly filePath: string;
  readonly problem: StateFileProblem;

  constructor({
    filePath,
    problem,
    detail,
    cause,
  }: {
    readonly filePath: string;
    readonly problem: StateFileProblem;
    readonly detail: string;
    readonly cause?: unknown;
  }) {
    super(`State file ${filePath} refused (${problem}): ${detail}`, { cause });
    this.name = "StateFileError";
    this.filePath = filePath;
    this.problem = problem;
  }
}

type StateFileRead<Schema extends TSchema> =
  | { readonly found: false }
  | { readonly found: true; readonly data: Static<Schema> };

/** Read the private file, reporting a refusal as a `StateFileError`. */
function readPrivateContent({
  filePath,
  maxBytes,
}: {
  readonly filePath: string;
  readonly maxBytes: number;
}) {
  try {
    return readPrivateRegularFile({ filePath, maxBytes });
  } catch (cause) {
    if (!(cause instanceof PrivateFileError)) throw cause;
    throw new StateFileError({
      filePath,
      problem: cause.problem,
      detail: cause.detail,
      cause,
    });
  }
}

function parseEnvelope({
  filePath,
  content,
}: {
  readonly filePath: string;
  readonly content: string;
}): Static<typeof stateEnvelopeSchema> {
  try {
    return parseOrThrow({
      unverifiedData: JSON.parse(content),
      schema: stateEnvelopeSchema,
      message: "Invalid state file envelope",
    });
  } catch (cause) {
    throw new StateFileError({
      filePath,
      problem: "malformed",
      detail: "it is not a { version, data } JSON document",
      cause,
    });
  }
}

function parseData<Schema extends TSchema>({
  filePath,
  unverifiedData,
  schema,
}: {
  readonly filePath: string;
  readonly unverifiedData: unknown;
  readonly schema: Schema;
}): Static<Schema> {
  try {
    return parseOrThrow({
      unverifiedData,
      schema,
      message: "Invalid state file data",
    });
  } catch (cause) {
    throw new StateFileError({
      filePath,
      problem: "invalid_data",
      detail: cause instanceof Error ? cause.message : String(cause),
      cause,
    });
  }
}

/**
 * Read a state file of exactly `version`. The directory must be private and
 * the file a private regular file no larger than `maxBytes`. A missing file
 * is `{ found: false }`. A directory that is not private throws an
 * `UnsafeDirectoryError`; anything else wrong with the file throws a
 * `StateFileError`.
 */
export function readStateFile<Schema extends TSchema>({
  filePath,
  version,
  schema,
  maxBytes,
}: {
  readonly filePath: string;
  readonly version: number;
  readonly schema: Schema;
  readonly maxBytes: number;
}): StateFileRead<Schema> {
  assertPrivateDirectory({ directory: path.dirname(filePath) });
  const read = readPrivateContent({ filePath, maxBytes });
  if (!read.found) return { found: false };
  const { content } = read;
  const envelope = parseEnvelope({ filePath, content: content.toString() });
  if (envelope.version > version)
    throw new StateFileError({
      filePath,
      problem: "future_version",
      detail: `it is version ${envelope.version}; this build reads version ${version}`,
    });
  if (envelope.version < version)
    throw new StateFileError({
      filePath,
      problem: "unknown_version",
      detail: `it is version ${envelope.version}, which this build cannot read (${version})`,
    });
  return {
    found: true,
    data: parseData({
      filePath,
      unverifiedData: envelope.data,
      schema,
    }),
  };
}

type StateFileWrite<Schema extends TSchema> = {
  readonly filePath: string;
  readonly version: number;
  readonly schema: Schema;
  readonly data: Static<Schema>;
  readonly maxBytes: number;
};

/**
 * Validate `data` against its schema and write it beside the state file,
 * mode 0600, for the caller to publish or discard. The directory must be
 * private. Refuses content over `maxBytes`, so a file this writes can always
 * be read back.
 */
export function stageStateFile<Schema extends TSchema>({
  filePath,
  version,
  schema,
  data,
  maxBytes,
}: StateFileWrite<Schema>): StagedFile {
  assertPrivateDirectory({ directory: path.dirname(filePath) });
  const content = JSON.stringify({
    version,
    data: parseData({ filePath, unverifiedData: data, schema }),
  });
  const bytes = Buffer.byteLength(content);
  if (bytes > maxBytes)
    throw new StateFileError({
      filePath,
      problem: "oversize",
      detail: `it would be ${bytes} bytes, over the ${maxBytes} byte limit`,
    });
  return stageFile({ filePath, content });
}

/** Replace the state file durably with what `stageStateFile` writes. */
export function writeStateFile<Schema extends TSchema>(
  file: StateFileWrite<Schema>,
): void {
  publishOrDiscard({ staged: stageStateFile(file) });
}
