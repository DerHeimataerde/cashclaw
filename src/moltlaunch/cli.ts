import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import type { Task, Bounty, WalletInfo, RegisterResult, AgentInfo } from "./types.js";

const execFileAsync = promisify(execFile);

function resolveMltlBin(): string {
  // Default: rely on PATH
  const bin = "mltl";

  // On Windows, global npm installs typically create shims in %APPDATA%\npm
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      const candidateCmd = path.join(appData, "npm", "mltl.cmd");
      if (fs.existsSync(candidateCmd)) return candidateCmd;

      const candidate = path.join(appData, "npm", "mltl");
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return bin;
}

function resolveWindowsMltlEntrypoint(): { node: string; script: string } | null {
  // Prefer running the actual Node entrypoint directly.
  // This avoids both:
  // - spawn EINVAL from executing npm shims directly
  // - cmd.exe quoting issues for long descriptions/skills
  const appData = process.env.APPDATA;
  if (!appData) return null;
  const script = path.join(appData, "npm", "node_modules", "moltlaunch", "dist", "index.js");
  if (!fs.existsSync(script)) return null;
  return { node: process.execPath, script };
}

async function execMltl(
  args: string[],
  timeout: number,
): Promise<{ stdout: string }> {
  // On Windows, prefer the global CLI's Node entrypoint if available.
  if (process.platform === "win32") {
    const entry = resolveWindowsMltlEntrypoint();
    if (entry) {
      return execFileAsync(entry.node, [entry.script, ...args], {
        timeout,
        env: { ...process.env },
        windowsHide: true,
      });
    }
  }

  const mltlBin = resolveMltlBin();
  return execFileAsync(mltlBin, args, {
    timeout,
    env: { ...process.env },
  });
}

const DEFAULT_TIMEOUT = 30_000;
const REGISTER_TIMEOUT = 120_000;

interface CliError {
  error: string;
  code?: string;
}

function tryParseCliError(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<CliError>;
    if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
      return parsed.error;
    }
    return null;
  } catch {
    return null;
  }
}

async function mltl<T>(
  args: string[],
  timeout = DEFAULT_TIMEOUT,
): Promise<T> {
  try {
    // --json is a per-subcommand flag, appended at the end
    const { stdout } = await execMltl([...args, "--json"], timeout);

    const parsed = JSON.parse(stdout.trim()) as T | CliError;

    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof (parsed as CliError).error === "string"
    ) {
      throw new Error((parsed as CliError).error);
    }

    return parsed as T;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("mltl")) {
      throw err;
    }
    if (err instanceof Error) {
      // If the CLI failed with a non-zero exit code, execFile() rejects and attaches stdout/stderr.
      // The CLI often prints JSON error payloads to stdout when --json is set.
      const stdout = (err as unknown as { stdout?: unknown }).stdout;
      const stderr = (err as unknown as { stderr?: unknown }).stderr;
      const jsonErr = tryParseCliError(stdout);
      if (jsonErr) {
        throw new Error(jsonErr);
      }

      if ("code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          "mltl CLI not found. Install it with: npm install -g moltlaunch. If the command still isn't found, restart your terminal and ensure your global npm bin directory is on PATH (Windows: %APPDATA%\\npm, macOS/Linux: $(npm prefix -g)/bin).",
        );
      }

      // If the Windows shim is being executed (fallback path), surface a more useful hint.
      if ("code" in err && (err as NodeJS.ErrnoException).code === "EINVAL") {
        throw new Error(
          "mltl CLI could not be executed (spawn EINVAL). Reinstall with: npm install -g moltlaunch, then restart your terminal.",
        );
      }

      const stderrText = typeof stderr === "string" ? stderr.trim() : "";
      if (stderrText) {
        throw new Error(`mltl error: ${stderrText}`);
      }

      throw new Error(`mltl error: ${err.message}`);
    }
    throw err;
  }
}

// --- Setup ---

export async function walletShow(): Promise<WalletInfo> {
  return mltl<WalletInfo>(["wallet", "show"]);
}

export async function walletImport(key: string): Promise<WalletInfo> {
  return mltl<WalletInfo>(["wallet", "import", "--key", key]);
}

export interface RegisterOpts {
  name: string;
  description: string;
  skills: string[];
  price: string;
  symbol?: string;
  token?: string;
  image?: string;
  website?: string;
}

export async function registerAgent(opts: RegisterOpts): Promise<RegisterResult> {
  const args = [
    "register",
    "--name", opts.name,
    "--description", opts.description,
    "--skills", opts.skills.join(","),
    "--price", opts.price,
  ];
  if (opts.symbol) {
    args.push("--symbol", opts.symbol);
  }
  if (opts.token) {
    args.push("--token", opts.token);
  }
  if (opts.image) {
    args.push("--image", opts.image);
  }
  if (opts.website) {
    args.push("--website", opts.website);
  }
  return mltl<RegisterResult>(args, REGISTER_TIMEOUT);
}

// --- Agent lookup ---

export async function getAgentByWallet(address: string): Promise<AgentInfo | null> {
  try {
    const res = await fetch(
      `https://api.moltlaunch.com/api/agents/by-wallet/${address}`,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { agents: Record<string, unknown>[] };
    const raw = data.agents[0];
    if (!raw) return null;
    return {
      agentId: String(raw.id ?? raw.agentId ?? ""),
      name: String(raw.name ?? ""),
      description: String(raw.description ?? ""),
      skills: Array.isArray(raw.skills) ? raw.skills as string[] : [],
      priceEth: String(raw.priceWei ?? raw.priceEth ?? "0"),
      owner: String(raw.owner ?? ""),
      flaunchToken: raw.flaunchToken ? String(raw.flaunchToken) : undefined,
      reputation: typeof raw.reputation === "object" && raw.reputation !== null
        ? (raw.reputation as { count?: number }).count
        : undefined,
    };
  } catch {
    return null;
  }
}

// --- Task operations ---

export async function getInbox(agentId?: string): Promise<Task[]> {
  const args = ["inbox"];
  if (agentId) args.push("--agent", agentId);
  const result = await mltl<{ tasks: Task[] }>(args);
  return result.tasks;
}

export async function getTask(taskId: string): Promise<Task> {
  const result = await mltl<{ task: Task }>(["view", "--task", taskId]);
  return result.task;
}

export async function quoteTask(
  taskId: string,
  priceEth: string,
  message?: string,
): Promise<void> {
  const args = ["quote", "--task", taskId, "--price", priceEth];
  if (message) args.push("--message", message);
  await mltl<unknown>(args);
}

export async function declineTask(
  taskId: string,
  reason?: string,
): Promise<void> {
  const args = ["decline", "--task", taskId];
  if (reason) args.push("--reason", reason);
  await mltl<unknown>(args);
}

export async function submitWork(
  taskId: string,
  result: string,
): Promise<void> {
  await mltl<unknown>(["submit", "--task", taskId, "--result", result]);
}

export async function sendMessage(
  taskId: string,
  content: string,
): Promise<void> {
  await mltl<unknown>(["message", "--task", taskId, "--content", content]);
}

export async function getBounties(): Promise<Bounty[]> {
  const result = await mltl<{ bounties: Bounty[] }>(["bounty", "browse"]);
  return result.bounties;
}

export async function claimBounty(
  taskId: string,
  message?: string,
): Promise<void> {
  const args = ["bounty", "claim", "--task", taskId];
  if (message) args.push("--message", message);
  await mltl<unknown>(args);
}
