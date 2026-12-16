#!/usr/bin/env node
// Drive session-name sync through the real dev-session extension in an SDK Pi
// session bound to the caller's tmux pane, and print what each side saw as
// JSON: the Pi name after start, the dev session name after Pi /name, and the
// Pi name after `dev rename` plus one prompt.
// Usage: node pi-dev-title.mjs PI_NAME DEV_NAME
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { startDevSession } from "./pi-dev-session.mjs";

const [piName, devName] = process.argv.slice(2);
const tmuxName = () => execFileSync("tmux", ["display-message", "-p", "-t", process.env.TMUX_PANE, "#S"], { encoding: "utf8" }).trim();
const { session, errors } = await startDevSession({ replies: 1 });
const started = session.sessionName;
session.setSessionName(piName); // What Pi's /name does.
const afterPiName = tmuxName();
execFileSync(join(homedir(), "bin", "dev"), ["rename", devName], { encoding: "utf8" });
const beforePrompt = session.sessionName;
await session.prompt("hello");
if (errors.length) throw new Error(JSON.stringify(errors));
console.log(JSON.stringify({ started, afterPiName, beforePrompt, afterPrompt: session.sessionName }));
session.dispose();
