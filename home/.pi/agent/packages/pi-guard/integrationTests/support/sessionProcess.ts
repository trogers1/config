import {
  spawn,
  type ChildProcess,
  type StdioOptions,
} from "node:child_process";
import net from "node:net";
import { Type, type Static } from "typebox";
import { parseOrThrow } from "../../modules/policyHelpers";
import {
  parseMessage,
  protocolMethods,
  type RequestMessage,
} from "../../modules/protocol.lib";
import { handshake, type DaemonClient } from "./daemonClient";
import { requestMessage } from "./protocolSamples";

// Real session processes for lineage tests (D30). Each is a real Node process
// that connects to the daemon's request socket, can register a session on
// command, and can spawn another copy of itself as a child, so the daemon
// reads real kernel ancestry. Commands arrive as JSON lines on fd 3 and events
// leave as JSON lines on stdout. A command may be forwarded down the tree to a
// descendant by the chain of child ids, so a test drives any process from the
// root it started. Fd 3 rather than stdin, because a shell's background job
// has its stdin redirected from /dev/null.

const scriptPath = import.meta.filename;
const controlFd = 3;
const tsxImportFlag = "--import";

/** How a process starts its child. */
export const spawnVias = {
  /** The child's parent is this process. */
  direct: "direct",
  /** The child's parent is an intermediate shell, whose parent is this process. */
  shell: "shell",
  /** The shell exits at once, so the child is reparented to launchd. */
  orphan: "orphan",
} as const;
type SpawnVia = (typeof spawnVias)[keyof typeof spawnVias];

const commandSchema = Type.Cyclic(
  {
    Command: Type.Union([
      Type.Object({
        cmd: Type.Literal("register"),
        startupCwd: Type.String(),
        posture: protocolMethods["session.register"].params.properties.posture,
      }),
      Type.Object({ cmd: Type.Literal("disconnect") }),
      /** Send an adapter request on the connection that registered last. */
      Type.Object({ cmd: Type.Literal("request"), message: Type.Unknown() }),
      Type.Object({
        cmd: Type.Literal("spawn"),
        via: Type.Union([
          Type.Literal(spawnVias.direct),
          Type.Literal(spawnVias.shell),
          Type.Literal(spawnVias.orphan),
        ]),
      }),
      Type.Object({
        cmd: Type.Literal("run"),
        argv: Type.Array(Type.String(), { minItems: 1 }),
      }),
      Type.Object({
        cmd: Type.Literal("forward"),
        id: Type.Integer(),
        command: Type.Ref("Command"),
      }),
      Type.Object({ cmd: Type.Literal("exit") }),
    ]),
  },
  "Command",
);
type Command = Static<typeof commandSchema>;

const eventSchema = Type.Cyclic(
  {
    Event: Type.Union([
      Type.Object({
        event: Type.Literal("registered"),
        response: Type.Unknown(),
      }),
      Type.Object({ event: Type.Literal("spawned"), id: Type.Integer() }),
      /**
       * A `request`'s response, and the events the connection received
       * that no earlier answer took: those before it, in order.
       */
      Type.Object({
        event: Type.Literal("answered"),
        response: Type.Unknown(),
        events: Type.Array(Type.Unknown()),
      }),
      Type.Object({
        event: Type.Literal("ran"),
        status: Type.Union([Type.Integer(), Type.Null()]),
        stdout: Type.String(),
        stderr: Type.String(),
      }),
      Type.Object({
        event: Type.Literal("fromChild"),
        id: Type.Integer(),
        message: Type.Ref("Event"),
      }),
    ]),
  },
  "Event",
);
type ProcessEvent = Static<typeof eventSchema>;

const argumentsSchema = Type.Object({ socketPath: Type.String() });
type ProcessArguments = Static<typeof argumentsSchema>;

function jsonLines({
  stream,
  onLine,
}: {
  readonly stream: NodeJS.ReadableStream;
  readonly onLine: (line: string) => void;
}) {
  let buffered = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  });
}

function launchArguments({
  processArguments,
}: {
  readonly processArguments: ProcessArguments;
}): string[] {
  return [tsxImportFlag, "tsx", scriptPath, JSON.stringify(processArguments)];
}

function startCopy({
  processArguments,
  via,
}: {
  readonly processArguments: ProcessArguments;
  readonly via: SpawnVia;
}): ChildProcess {
  const args = launchArguments({ processArguments });
  const stdio: StdioOptions = ["ignore", "pipe", "inherit", "pipe"];
  switch (via) {
    case spawnVias.direct:
      return spawn(process.execPath, args, { stdio });
    case spawnVias.shell:
      // Not `exec`, and the status is passed on, so the shell stays the parent.
      return spawn(
        "/bin/sh",
        [
          "-c",
          '"$@"; status=$?; exit $status',
          "sh",
          process.execPath,
          ...args,
        ],
        { stdio },
      );
    case spawnVias.orphan:
      return spawn(
        "/bin/sh",
        ["-c", '"$@" &', "sh", process.execPath, ...args],
        { stdio },
      );
  }
}

/** The process side: what a spawned copy of this file runs. */
function main({
  processArguments,
}: {
  readonly processArguments: ProcessArguments;
}): void {
  const emit = ({ event }: { readonly event: ProcessEvent }) => {
    process.stdout.write(`${JSON.stringify(event)}\n`);
  };
  const clients: DaemonClient[] = [];
  const children: { readonly control: net.Socket }[] = [];

  const handle = async ({ command }: { readonly command: Command }) => {
    switch (command.cmd) {
      case "register": {
        const connected = await handshake({
          socketPath: processArguments.socketPath,
          role: "adapter",
        });
        const { client } = connected;
        clients.push(client);
        const request = requestMessage({
          method: "session.register",
          requestId: 0,
        });
        client.send({
          message: {
            ...request,
            params: {
              ...request.params,
              startupCwd: command.startupCwd,
              ...(command.posture === undefined
                ? {}
                : { posture: command.posture }),
            },
          },
        });
        emit({
          event: { event: "registered", response: await client.nextFrame() },
        });
        return;
      }
      case "spawn": {
        const child = startCopy({ processArguments, via: command.via });
        const id = children.length;
        const control = child.stdio[controlFd];
        if (!(control instanceof net.Socket) || child.stdout === null)
          throw new Error("The child has no control or output pipe");
        children.push({ control });
        jsonLines({
          stream: child.stdout,
          onLine: (line) =>
            emit({
              event: {
                event: "fromChild",
                id,
                message: parseOrThrow({
                  unverifiedData: JSON.parse(line),
                  schema: eventSchema,
                  message: "a child's event",
                }),
              },
            }),
        });
        emit({ event: { event: "spawned", id } });
        return;
      }
      case "run": {
        // A child of this process, with only PATH, its output collected.
        const [file, ...args] = command.argv;
        if (file === undefined) throw new Error("run needs an argv");
        const run = spawn(file, args, {
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        run.stdout.setEncoding("utf8").on("data", (data: string) => {
          stdout += data;
        });
        run.stderr.setEncoding("utf8").on("data", (data: string) => {
          stderr += data;
        });
        const status = await new Promise<number | null>((resolve, reject) => {
          run.once("error", reject);
          run.once("close", resolve);
        });
        emit({ event: { event: "ran", status, stdout, stderr } });
        return;
      }
      case "forward": {
        const child = children[command.id];
        if (child === undefined) throw new Error(`No child ${command.id}`);
        child.control.write(`${JSON.stringify(command.command)}\n`);
        return;
      }
      case "request": {
        const client = clients.at(-1);
        if (client === undefined) throw new Error("request needs a session");
        const message = parseMessage({
          direction: "toDaemon",
          role: "adapter",
          unverifiedMessage: command.message,
        });
        client.send({ message });
        const response = await client.nextResponse();
        emit({
          event: { event: "answered", response, events: client.takeQueued() },
        });
        return;
      }
      case "disconnect":
        for (const client of clients.splice(0)) client.destroy();
        return;
      case "exit":
        for (const client of clients) client.destroy();
        for (const child of children) child.control.destroy();
        process.exit(0);
    }
  };

  const control = new net.Socket({ fd: controlFd, readable: true });
  jsonLines({
    stream: control,
    onLine: (line) => {
      void handle({
        command: parseOrThrow({
          unverifiedData: JSON.parse(line),
          schema: commandSchema,
          message: "a command",
        }),
      }).catch((error: unknown) => {
        process.stderr.write(`${String(error)}\n`);
        process.exit(1);
      });
    },
  });
  // The parent's end of the control pipe closing ends the process.
  control.once("close", () => process.exit(0));
}

if (process.argv[1] === scriptPath)
  main({
    processArguments: parseOrThrow({
      unverifiedData: JSON.parse(process.argv[2] ?? ""),
      schema: argumentsSchema,
      message: "session process arguments",
    }),
  });

/** A process in a test's tree, named by the chain of child ids from the root. */
export type ProcessPath = readonly number[];

type Waiter = {
  readonly path: ProcessPath;
  readonly event: ProcessEvent["event"];
  readonly resolve: (event: ProcessEvent) => void;
};

/** The root of a tree of real session processes, driven from the test. */
export type SessionProcessTree = {
  /**
   * Register a session for the process at `path`, on a new connection;
   * returns the daemon's response.
   */
  readonly register: ({
    path,
    startupCwd,
    posture,
  }: {
    readonly path: ProcessPath;
    readonly startupCwd: string;
    readonly posture?: Extract<Command, { cmd: "register" }>["posture"];
  }) => Promise<unknown>;
  /**
   * Send `message` on the connection the process at `path` registered on
   * last; returns its response, unparsed.
   */
  readonly request: ({
    path,
    message,
  }: {
    readonly path: ProcessPath;
    readonly message: RequestMessage;
  }) => Promise<unknown>;
  /** As `request`, with the events that arrived before its response. */
  readonly exchange: ({
    path,
    message,
  }: {
    readonly path: ProcessPath;
    readonly message: RequestMessage;
  }) => Promise<{
    readonly response: unknown;
    readonly events: readonly unknown[];
  }>;
  /** Close the process's connections, which ends its sessions; it keeps running. */
  readonly disconnect: ({ path }: { readonly path: ProcessPath }) => void;
  /** Start a child of the process at `path`; returns the child's id under it. */
  readonly spawnChild: ({
    path,
    via,
  }: {
    readonly path: ProcessPath;
    readonly via: SpawnVia;
  }) => Promise<number>;
  /** Run `argv` as a child of the process at `path` and wait for it to exit. */
  readonly run: ({
    path,
    argv,
  }: {
    readonly path: ProcessPath;
    readonly argv: readonly string[];
  }) => Promise<Omit<Extract<ProcessEvent, { event: "ran" }>, "event">>;
  /** Stop the process at `path` (and with it, its connection). */
  readonly stop: ({ path }: { readonly path: ProcessPath }) => void;
  /** Stop the whole tree. */
  readonly dispose: () => void;
};

function wrap({
  path: chain,
  command,
}: {
  readonly path: ProcessPath;
  readonly command: Command;
}): Command {
  return chain.reduceRight<Command>(
    (inner, id) => ({ cmd: "forward", id, command: inner }),
    command,
  );
}

/** Start the root process of a tree; nothing is registered until told to. */
export function startSessionProcessTree({
  socketPath,
}: {
  readonly socketPath: string;
}): SessionProcessTree {
  const root = startCopy({
    processArguments: { socketPath },
    via: spawnVias.direct,
  });
  const control = root.stdio[controlFd];
  if (!(control instanceof net.Socket) || root.stdout === null)
    throw new Error("The root has no control or output pipe");
  const waiters: Waiter[] = [];
  const seen: { path: ProcessPath; event: ProcessEvent }[] = [];

  const deliver = ({
    chain,
    event,
  }: {
    readonly chain: ProcessPath;
    readonly event: ProcessEvent;
  }) => {
    if (event.event === "fromChild")
      return deliver({ chain: [...chain, event.id], event: event.message });
    const index = waiters.findIndex(
      (waiter) =>
        waiter.event === event.event && waiter.path.join() === chain.join(),
    );
    const waiter = index < 0 ? undefined : waiters.splice(index, 1)[0];
    if (waiter === undefined) seen.push({ path: chain, event });
    else waiter.resolve(event);
  };
  jsonLines({
    stream: root.stdout,
    onLine: (line) =>
      deliver({
        chain: [],
        event: parseOrThrow({
          unverifiedData: JSON.parse(line),
          schema: eventSchema,
          message: "a process event",
        }),
      }),
  });

  const expect = ({
    chain,
    event,
  }: {
    readonly chain: ProcessPath;
    readonly event: ProcessEvent["event"];
  }) =>
    new Promise<ProcessEvent>((resolve) => {
      const early = seen.findIndex(
        (entry) =>
          entry.event.event === event && entry.path.join() === chain.join(),
      );
      const found = early < 0 ? undefined : seen.splice(early, 1)[0];
      if (found !== undefined) resolve(found.event);
      else waiters.push({ path: chain, event, resolve });
    });
  const send = ({
    chain,
    command,
  }: {
    readonly chain: ProcessPath;
    readonly command: Command;
  }) => control.write(`${JSON.stringify(wrap({ path: chain, command }))}\n`);

  const exchange = async ({
    chain,
    message,
  }: {
    readonly chain: ProcessPath;
    readonly message: RequestMessage;
  }) => {
    const reply = expect({ chain, event: "answered" });
    send({ chain, command: { cmd: "request", message } });
    const event = await reply;
    if (event.event !== "answered") throw new Error("Wrong event");
    const { response, events } = event;
    return { response, events };
  };

  return {
    register: async ({ path: chain, startupCwd, posture }) => {
      const reply = expect({ chain, event: "registered" });
      send({ chain, command: { cmd: "register", startupCwd, posture } });
      const event = await reply;
      if (event.event !== "registered") throw new Error("Wrong event");
      return event.response;
    },
    spawnChild: async ({ path: chain, via }) => {
      const reply = expect({ chain, event: "spawned" });
      send({ chain, command: { cmd: "spawn", via } });
      const event = await reply;
      if (event.event !== "spawned") throw new Error("Wrong event");
      return event.id;
    },
    run: async ({ path: chain, argv }) => {
      const reply = expect({ chain, event: "ran" });
      send({ chain, command: { cmd: "run", argv: [...argv] } });
      const event = await reply;
      if (event.event !== "ran") throw new Error("Wrong event");
      const { status, stdout, stderr } = event;
      return { status, stdout, stderr };
    },
    request: async ({ path: chain, message }) =>
      (await exchange({ chain, message })).response,
    exchange: ({ path: chain, message }) => exchange({ chain, message }),
    disconnect: ({ path: chain }) =>
      send({ chain, command: { cmd: "disconnect" } }),
    stop: ({ path: chain }) => send({ chain, command: { cmd: "exit" } }),
    dispose: () => {
      root.kill("SIGKILL");
    },
  };
}
