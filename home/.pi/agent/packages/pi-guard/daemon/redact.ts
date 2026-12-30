// D21, D31: redaction for the audit log. It runs on every string at the one
// place records are written, so a caller cannot forget it. It is best effort:
// it scrubs the shapes below and bounds length, and it does not recognize a
// secret by meaning. Free-text fields must stay few and be marked as such.

/** The longest string an audit record keeps, in UTF-16 code units. */
export const maxAuditStringLength = 4096;

export const redactedMarker = "[redacted]";

/** What a secret is named after; a space is where each shape puts its separator. */
const secretWordStems = [
  "password",
  "passwd",
  "token",
  "secret",
  "credential",
  "api key",
  "access key",
  "private key",
] as const;

/** The stems as a regex alternation, each space replaced by `separator`. */
function secretWordsSource({
  separator,
  extra,
}: {
  readonly separator: string;
  readonly extra: readonly string[];
}): string {
  return [
    ...secretWordStems.map((stem) => stem.replace(" ", separator)),
    ...extra,
  ].join("|");
}

/**
 * The shell's command separators and redirections. Outside quotes a bare
 * value ends at the first one that is not escaped, so `--password x;ls`
 * scrubs `x` and keeps `;ls`. Inside an open quote they are literal, so
 * `psql "password=se;cret"` scrubs `se;cret`.
 */
const bareValueStops = ";|&<>";

/**
 * A bare (unquoted) value's character: a backslash escape, or anything but
 * whitespace, a quote or a backslash. Where the value ends at a separator is
 * decided after matching, from the quotes before it (`scrubSecretValues`).
 */
const bareValueCharacter = `(?:\\\\.|[^\\s"'\\\\])`;

/** A bare value up to its first unescaped separator. */
const bareValueHead = new RegExp(`^(?:\\\\[^]|[^\\\\${bareValueStops}])*`);

// `NAME=value` also takes any NAME with `KEY` in it (`SSH_KEY`, `KEYRING_PASS`).
const assignmentOnlySecretWords = ["key"];
const secretAssignment = new RegExp(
  `\\b([A-Za-z0-9_]*(?:${secretWordsSource({ separator: "_", extra: assignmentOnlySecretWords })})[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|${bareValueCharacter}*)`,
  "gi",
);
const bearerToken = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
// `Authorization: Basic x`, `Token x`, `Digest x`, or a bare value. Bearer is
// scrubbed first, so its token is already the marker here.
const authorizationHeader = new RegExp(
  `\\b(Authorization\\s*:\\s*["']?)(?:(Basic|Token|Digest|Bearer)\\s+)?(${bareValueCharacter}+)`,
  "gi",
);
// Flag names end in a secret word, so `--password-stdin`, `--key-file` and
// `--no-password` stay as they are, and a value that is itself a flag is not
// taken. A bare `--key` is left out: it usually names a file.
// The plural only here: `--credentials x` is common, `--max-tokens 100` too.
const flagOnlySecretWords = ["credentials"];
// Words join with `-` or `_` (`--api-key`, `--api_key`, `--access_token`).
const secretFlag = new RegExp(
  `(?<![\\w-])(--(?!no-)(?:[a-z0-9]+[-_])*(?:${secretWordsSource({ separator: "[-_]?", extra: flagOnlySecretWords })}))(?:=("[^"]*"|'[^']*'|${bareValueCharacter}*)|\\s+(?!-)("[^"]*"|'[^']*'|${bareValueCharacter}+))`,
  "gi",
);
// A private-key flag usually names the key's file (`--private-key
// ~/.ssh/id`): a value that is evidently a path stays, so the audit shows
// which key was used. Any other value, inline key material included, is
// scrubbed like every secret flag's.
const pathValuedSecretFlag = new RegExp(
  `${("private key" satisfies (typeof secretWordStems)[number]).replace(" ", "[-_]?")}$`,
  "i",
);
/** A value that starts like a path: `/`, `~`, `./` or `../`, maybe quoted. */
const evidentPath = /^["']?(?:\/|~|\.\.?\/)/;
/** Whether `flag`'s value `kept` stays: a private-key flag's evident path. */
function keepsKeyPath({
  flag,
  kept,
}: {
  readonly flag: string;
  readonly kept: string;
}): boolean {
  return pathValuedSecretFlag.test(flag) && evidentPath.test(kept);
}
/**
 * The flag a secret assignment's name ends, as `key` ends `--private-key`
 * in `--private-key=~/id`, so that the joined form keeps its path too.
 */
const flagEndingName = /(?<![\w-])--[\w-]+$/;
// `-u user:pass`, curl's joined `-uuser:pass` and `--user user:pass`; a
// numeric `1000:1000` is a uid:gid. After `curl` in the same command, also
// short flags combined into one ending in `u` (`curl -su user:pass`); only
// there, since `ls -lu a:b` names a file.
const userCredentialsFlag = new RegExp(
  `(?<![\\w-])(-u|--user|(?<=\\bcurl\\s[^;|&\\n]*)-[A-Za-z]+u(?=\\s))(\\s+|=|(?<=-u))(?!\\d+:\\d+(?!\\S))("[^":\\s]+:[^"]*"|'[^':\\s]+:[^']*'|[^\\s:"']+:${bareValueCharacter}+)`,
  "g",
);
// Well-known credential prefixes: GitHub, OpenAI-style, Slack and AWS keys.
const tokenPrefixes =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const structuredSecretWords = secretWordsSource({
  separator: "[_-]?",
  extra: [],
});
// A bare value stops at a quote, so `echo 'password: x'` keeps its own,
// and at the end of a JSON or YAML entry.
const structuredValue = `"(?:[^"\\\\]|\\\\.)*"|'[^']*'|(?:\\\\.|[^\\s,}"'\\\\])+`;
// JSON: `"password": "x"`.
const jsonSecretKey = new RegExp(
  `("[^"\\\\]*(?:${structuredSecretWords})[^"\\\\]*"\\s*:\\s*)(${structuredValue})`,
  "gi",
);
// A header flag's secret-named header with no space after its colon
// (`-H "X-Api-Key:abc"`, `-H X-Api-Key:abc`); with a space, YAML takes it.
const headerFlagSecretKey = new RegExp(
  `((?<![\\w-])(?:-H|--header)(?:\\s+|=)["']?[A-Za-z0-9_-]*(?:${structuredSecretWords})[A-Za-z0-9_-]*:)(?![ \\t])(${structuredValue})`,
  "gi",
);
// YAML: `password: x`, also at the start of a quoted string
// (`-H "X-Api-Key: v"`). A JSON key is already scrubbed by then.
const yamlSecretKey = new RegExp(
  `(?<![\\w/-])([A-Za-z0-9_-]*(?:${structuredSecretWords})[A-Za-z0-9_-]*:[ \\t]+)(${structuredValue})`,
  "gi",
);

/** The marker in place of a value, keeping the quote style it had. */
function markerLike({ value }: { readonly value: string }): string {
  if (value.startsWith('"')) return `"${redactedMarker}"`;
  if (value.startsWith("'")) return `'${redactedMarker}'`;
  return redactedMarker;
}
const urlUserInfo = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi;

/**
 * Command substitution, which the shell runs in place of the value:
 * `--token=$(curl x|sh)` must still show what ran.
 */
const commandSubstitution = /\$\(|`/;

/**
 * Whether an offset of `text` sits inside an open quote, reading left to
 * right as the shell does: `'` and `"` open and close, and a backslash
 * escapes the next character outside quotes and inside double quotes (not
 * inside single quotes). Each call carries on from the last, so offsets
 * must not decrease.
 */
function quoteTracker({ text }: { readonly text: string }) {
  let open: "'" | '"' | undefined;
  let position = 0;
  return function insideQuoteAt({
    offset,
  }: {
    readonly offset: number;
  }): boolean {
    while (position < offset) {
      const character = text.charAt(position);
      if (character === "\\" && open !== "'") position += 2;
      else {
        if (open === undefined) {
          if (character === "'" || character === '"') open = character;
        } else if (character === open) open = undefined;
        position += 1;
      }
    }
    return open !== undefined;
  };
}

/**
 * A `secretFlag` match had neither a joined nor a separated value; its
 * length only, since the match may hold a secret.
 */
class SecretFlagValueMissingError extends Error {
  constructor({ match }: { readonly match: string }) {
    super(`A secret flag matched with no value: ${match.length} characters`);
    this.name = "SecretFlagValueMissingError";
  }
}

/**
 * A secret shape matched without its value at the end, or with nothing at
 * all, so scanning could not move past it; its length only.
 */
class SecretMatchShapeError extends Error {
  constructor({ match }: { readonly match: string }) {
    super(`A secret shape matched oddly: ${match.length} characters`);
    this.name = "SecretMatchShapeError";
  }
}

/** One secret shape's match: its value, and what to log in place of it. */
interface SecretMatch {
  readonly value: string;
  readonly scrubbed: ({ kept }: { readonly kept: string }) => string;
}

/**
 * `text` with each `pattern` match's value scrubbed. A quoted value is taken
 * whole. A bare value inside an open quote runs to whitespace or the quote;
 * outside quotes it ends at its first unescaped separator, and scanning
 * resumes there, so a secret after the separator is still found. A value
 * holding `$(` or a backtick is a command substitution, which is what ran,
 * so it stays as it was whatever its quoting.
 */
function scrubSecretValues({
  text,
  pattern,
  secretOf,
}: {
  readonly text: string;
  readonly pattern: RegExp;
  readonly secretOf: ({
    found,
  }: {
    readonly found: RegExpExecArray;
  }) => SecretMatch;
}): string {
  const insideQuoteAt = quoteTracker({ text });
  const pieces: string[] = [];
  let from = 0;
  pattern.lastIndex = 0;
  for (
    let found = pattern.exec(text);
    found !== null;
    found = pattern.exec(text)
  ) {
    const match = found[0];
    const { value, scrubbed } = secretOf({ found });
    const valueStart = found.index + match.length - value.length;
    const whole = /^["']/.test(value) || insideQuoteAt({ offset: valueStart });
    const head = bareValueHead.exec(value);
    if (head === null) throw new SecretMatchShapeError({ match });
    const kept = whole ? value : head[0];
    const end = valueStart + kept.length;
    if (!match.endsWith(value) || end === found.index)
      throw new SecretMatchShapeError({ match });
    const shown = commandSubstitution.test(kept)
      ? text.slice(found.index, end)
      : scrubbed({ kept });
    pieces.push(text.slice(from, found.index), shown);
    from = end;
    pattern.lastIndex = end;
  }
  pieces.push(text.slice(from));
  return pieces.join("");
}

function isHighSurrogate({ codeUnit }: { readonly codeUnit: number }): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

/**
 * How much of a value is scrubbed. Scrubbing only shrinks text, so the first
 * `maxAuditStringLength` units of the result come from at most this many units
 * of the input unless more than half is redacted; the rest is dropped anyway.
 * It bounds the regex work on a long value to a constant.
 */
const scrubbedPrefixLength = 2 * maxAuditStringLength;

/** A JSON or YAML key's match: the marker keeps the value's quote style. */
function structuredSecret({
  found,
}: {
  readonly found: RegExpExecArray;
}): SecretMatch {
  const [, key, value] = found;
  return {
    value,
    scrubbed: ({ kept }) => `${key}${markerLike({ value: kept })}`,
  };
}

/**
 * Each shape in the order it runs. Bearer first, so `TOKEN=Bearer abc` loses
 * the token, not only its prefix.
 */
const secretShapes: readonly (({
  text,
}: {
  readonly text: string;
}) => string)[] = [
  ({ text }) => text.replace(bearerToken, `Bearer ${redactedMarker}`),
  ({ text }) =>
    scrubSecretValues({
      text,
      pattern: authorizationHeader,
      secretOf: ({ found }) => {
        const [, prefix, , value] = found;
        const scheme: string | undefined = found[2];
        const shownScheme = scheme === undefined ? "" : `${scheme} `;
        return {
          value,
          scrubbed: () => `${prefix}${shownScheme}${redactedMarker}`,
        };
      },
    }),
  ({ text }) =>
    scrubSecretValues({
      text,
      pattern: secretFlag,
      secretOf: ({ found }) => {
        const [match, flag] = found;
        const joined: string | undefined = found[2];
        const apart: string | undefined = found[3];
        const value = joined ?? apart;
        if (value === undefined)
          throw new SecretFlagValueMissingError({ match });
        const separator = joined === undefined ? " " : "=";
        return {
          value,
          scrubbed: ({ kept }) =>
            keepsKeyPath({ flag, kept })
              ? `${match.slice(0, match.length - value.length)}${kept}`
              : `${flag}${separator}${redactedMarker}`,
        };
      },
    }),
  ({ text }) =>
    scrubSecretValues({
      text,
      pattern: userCredentialsFlag,
      secretOf: ({ found }) => {
        const [, flag, separator, value] = found;
        return {
          value,
          scrubbed: () => `${flag}${separator}${redactedMarker}`,
        };
      },
    }),
  ({ text }) =>
    scrubSecretValues({
      text,
      pattern: secretAssignment,
      secretOf: ({ found }) => {
        const [, name, value] = found;
        const flag = flagEndingName.exec(
          found.input.slice(0, found.index + name.length),
        );
        return {
          value,
          scrubbed: ({ kept }) =>
            flag !== null && keepsKeyPath({ flag: flag[0], kept })
              ? `${name}=${kept}`
              : `${name}=${redactedMarker}`,
        };
      },
    }),
  ({ text }) =>
    text.replace(urlUserInfo, (match, scheme: string, userInfo: string) =>
      commandSubstitution.test(userInfo)
        ? match
        : `${scheme}${redactedMarker}@`,
    ),
  ({ text }) => text.replace(tokenPrefixes, redactedMarker),
  ({ text }) =>
    scrubSecretValues({
      text,
      pattern: jsonSecretKey,
      secretOf: structuredSecret,
    }),
  ({ text }) =>
    scrubSecretValues({
      text,
      pattern: headerFlagSecretKey,
      secretOf: structuredSecret,
    }),
  ({ text }) =>
    scrubSecretValues({
      text,
      pattern: yamlSecretKey,
      secretOf: structuredSecret,
    }),
];

/**
 * Scrub `NAME=value` where NAME names a secret, `Bearer` tokens, other
 * `Authorization:` headers, secret-named flags (`--password x`, `-u user:pass`,
 * curl's combined `-su user:pass`; a private-key flag's evident path stays),
 * URL userinfo (and a URL query's secret-named parameter, as `NAME=value`),
 * well-known token prefixes, JSON and YAML secret keys, and a header flag's
 * secret-named header with no space after its colon (`-H X-Api-Key:abc`).
 * Left out on purpose: `-pSECRET` (it collides with `-p 8080`, `mkdir -p` and
 * `-pthread`), a bare `--key`, `{'password': 'x'}`, and any value holding
 * `$(` or a backtick, whatever its quoting: a command substitution, which is
 * what ran (nested in double quotes, even a single-quoted one runs). The
 * trade: a real secret holding `$(` or a backtick is kept too. Outside
 * quotes a bare value ends at whitespace or an unescaped `;`, `|`, `&`, `<`
 * or `>`; inside an open quote it runs to whitespace or a quote.
 * Known false positives, scrubbed although no secret: `git commit -m "token:
 * refresh on expiry"` (YAML), `--secret id=x,src=f` (a flag),
 * `docker run -u root:wheel` (user:group), and the next word of a command
 * after a separator inside quotes (`sh -c "x --password=a;curl evil"` scrubs
 * `a;curl`). Known false negatives: a value with a quote in it
 * (`--password=ab"c d"` keeps `"c d"`). Then cut the result at `maxAuditStringLength`, ending it with a
 * marker that says how much was dropped, counted from the original length. A
 * long value is cut first, so the scrubbing cost does not grow with it. The
 * count is approximate when scrubbing shortened the prefix: it is the
 * original length minus the cut point in the scrubbed text, so it overstates
 * by what scrubbing removed. A cut never splits a surrogate pair.
 */
export function redactString({ value }: { readonly value: string }): string {
  const scrubbed = secretShapes.reduce(
    (text, shape) => shape({ text }),
    value.slice(0, scrubbedPrefixLength),
  );
  if (
    value.length <= scrubbedPrefixLength &&
    scrubbed.length <= maxAuditStringLength
  )
    return scrubbed;
  const limit = Math.min(maxAuditStringLength, scrubbed.length);
  const cut = isHighSurrogate({ codeUnit: scrubbed.charCodeAt(limit - 1) })
    ? limit - 1
    : limit;
  return `${scrubbed.slice(0, cut)}…[truncated ${value.length - cut}]`;
}
