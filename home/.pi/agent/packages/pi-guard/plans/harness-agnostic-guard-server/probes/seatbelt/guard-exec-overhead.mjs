// P7: wall-clock overhead of `guard-exec` running /usr/bin/true against
// plain `sandbox-exec` with the same compiled profile. Run outside any agent
// sandbox (Seatbelt does not nest), with a release build that has the
// test-only spec-file entry point:
//
//   cargo build --release -p guard-exec --features test-spec-file \
//     --manifest-path native/Cargo.toml --target-dir <dir>
//   node guard-exec-overhead.mjs <dir>/release/guard-exec <exec-spec.json> [runs]
//
// The spec's argv must be ["/usr/bin/true"]. Runs alternate between the two
// commands after a warm-up, so drift affects both equally.
import { spawnSync } from "node:child_process";

const [guardExec, specFile, runsArgument = "300"] = process.argv.slice(2);
if (!guardExec || !specFile) {
  throw new Error(
    "usage: node guard-exec-overhead.mjs <guard-exec> <exec-spec.json> [runs]",
  );
}
const runs = Number.parseInt(runsArgument, 10);
const warmup = 20;

function mustSucceed({ command, args }) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args[0]} exited ${result.status}: ${result.stderr}`,
    );
  }
  return result.stdout;
}

const profile = mustSucceed({
  command: guardExec,
  args: ["--spec-file", specFile, "--print-sbpl"],
});
const variants = {
  "sandbox-exec": {
    command: "/usr/bin/sandbox-exec",
    args: ["-p", profile, "--", "/usr/bin/true"],
  },
  "guard-exec": { command: guardExec, args: ["--spec-file", specFile] },
};

function timeOnce({ command, args }) {
  const started = process.hrtime.bigint();
  mustSucceed({ command, args });
  return Number(process.hrtime.bigint() - started) / 1e6;
}

const samples = Object.fromEntries(
  Object.keys(variants).map((name) => [name, []]),
);
for (let index = 0; index < warmup + runs; index += 1) {
  for (const [name, variant] of Object.entries(variants)) {
    const elapsed = timeOnce(variant);
    if (index >= warmup) samples[name].push(elapsed);
  }
}

function percentile({ values, fraction }) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))
  ];
}

const report = Object.fromEntries(
  Object.entries(samples).map(([name, values]) => [
    name,
    {
      p50: percentile({ values, fraction: 0.5 }).toFixed(2),
      p95: percentile({ values, fraction: 0.95 }).toFixed(2),
    },
  ]),
);
const overhead = samples["guard-exec"].map(
  (value, index) => value - samples["sandbox-exec"][index],
);
report["paired overhead"] = {
  p50: percentile({ values: overhead, fraction: 0.5 }).toFixed(2),
  p95: percentile({ values: overhead, fraction: 0.95 }).toFixed(2),
};
console.log(
  JSON.stringify({ runs, profileBytes: profile.length, ms: report }, null, 2),
);
