import fs from "node:fs";
import path from "node:path";
import prettier from "prettier";
import {
  jsonSchemaDialect,
  protocolJsonSchemas,
} from "../modules/protocol.lib";

/** Write schemas/protocol/<family>.json, or with --check fail if stale. */
async function main(): Promise<void> {
  const outputDirectory = path.resolve(
    import.meta.dirname,
    "../schemas/protocol",
  );
  const check = process.argv.includes("--check");
  const expectedFiles = new Set<string>();
  for (const [family, schema] of Object.entries(protocolJsonSchemas)) {
    const fileName = `${family}.json`;
    expectedFiles.add(fileName);
    const outputPath = path.join(outputDirectory, fileName);
    const output = await prettier.format(
      JSON.stringify({
        $schema: jsonSchemaDialect,
        ...schema,
      }),
      { parser: "json" },
    );
    if (!check) {
      fs.mkdirSync(outputDirectory, { recursive: true });
      fs.writeFileSync(outputPath, output);
      continue;
    }
    const existing = fs.existsSync(outputPath)
      ? fs.readFileSync(outputPath, "utf8")
      : "";
    if (existing !== output)
      throw new Error(
        `schemas/protocol/${fileName} is stale; run npm run generate:protocol-schema`,
      );
  }
  const strays = fs.existsSync(outputDirectory)
    ? fs.readdirSync(outputDirectory).filter((name) => !expectedFiles.has(name))
    : [];
  if (strays.length > 0)
    throw new Error(
      `schemas/protocol has files no protocol family emits: ${strays.join(", ")}`,
    );
}

void main();
