/**
 * `CoveSandboxDriver`: Flue's `SandboxDriver` contract on one Cove VM.
 *
 * - `exec` streams `client.vms.exec` and collects the output, or goes through
 *   `client.vms.execWithSecrets` when a secrets selector is configured.
 * - File reads, writes and stats use Cove's file API (see `files.ts`) and fall
 *   back to plain commands over exec where the API refuses a path that a
 *   shell can still handle: symlinks anywhere in the path, directories, paths
 *   on the API's deny-list, guests whose agent predates the API.
 * - `readdir`, `mkdir` and `rm` have no API and always run over exec.
 *
 * Paths reach every helper command as separate argv elements (`"$1"`), never
 * spliced into a script, and are preceded by `--` where the tool takes options,
 * so spaces, quotes, newlines and leading dashes all survive.
 */
import { randomUUID } from "node:crypto";
import {
  type FileStat,
  SandboxDiedError,
  type SandboxDriver,
  SandboxOperationUnsupportedError,
  type ShellResult,
} from "@flue/runtime";
import type { CoveClient, ExecEvent, InjectSelector } from "@runcove/sdk";
import * as coveSdk from "@runcove/sdk";
import { apiErrorStatus, isDeadline, isPlainCoveError } from "./errors.ts";
import { type CoveFiles, fileErrorStatus } from "./files.ts";
import { buildScript, validateEnvName } from "./quote.ts";
import {
  abortableSleep,
  isRateLimited,
  isTransientFileError,
  MAX_TOTAL_RETRY_WAIT_MS,
  retryDelayMs,
  withRateLimitRetry,
} from "./retry.ts";

/** File-API calls retry 429s and 503 `unavailable` a few times. */
const FILE_RETRY = { retryOn: isTransientFileError, attempts: 4 };

/** The longest delay setTimeout honours. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Retries of an exec refused with 429 before it gives up. */
const RATE_LIMIT_RETRIES = 7;

/**
 * How long after its deadline the driver kills a command's process group. Cove
 * then has marked the command as timed out, and only waits for the output to
 * close, which background commands keep open.
 */
const KILL_AFTER_DEADLINE_MS = 250;

/** The part of `CoveClient` the driver uses. */
export interface CoveExecClient {
  vms: Pick<CoveClient["vms"], "exec" | "execWithSecrets">;
}

export type OutputStream = "stdout" | "stderr";

export interface CoveDriverOptions {
  /**
   * The file-transfer client. Without one, every file operation runs over
   * exec (base64 for content).
   */
  files?: CoveFiles;
  /**
   * Called with each output chunk as Cove streams it. Flue's contract only
   * returns the collected result; this hook is how an application shows
   * output live. Not called on the secrets path, which Cove buffers.
   */
  onOutput?: (chunk: string, stream: OutputStream) => void;
  /**
   * Run every `exec` through `execWithSecrets` with this selector, so the
   * selected secrets are injected into the command. Cove buffers this route
   * (no live output) and gives it no server-side deadline; the driver
   * enforces `timeoutMs` itself by killing the command's process group.
   */
  secrets?: InjectSelector;
  /**
   * Whether the client sends the exec request's `env` field. Trusted from the
   * installed `@runcove/sdk` only for a client that is an instance of its
   * `CoveClient`; for any other client (another copy of the SDK, a test
   * double) set it to `true` once you know that client's SDK is newer than
   * 0.5.2. Without it, `exec` refuses a non-empty `env`.
   */
  sendsExecEnv?: boolean;
}

interface ExecOptions {
  cwd?: string;
  /**
   * Sent as the exec request's `env`: the command's process environment, never
   * its argv. Refused with a `TypeError` when the driver has `secrets`, whose
   * route has no such field; put tokens in `secrets` instead.
   */
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** `timeoutMs` as Cove's whole-second `timeout_secs`: rounded up, never zero. */
export function timeoutSecsFor(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined;
  return Math.max(1, Math.ceil(timeoutMs / 1000));
}

/**
 * The deadline for one upload, in place of the client's `timeoutMs`, which
 * would otherwise bound the whole transfer: a client built with a short
 * deadline for its API calls would cut large writes off. The server ends a
 * transfer that averages under 256 KiB/s (60 s at the least), so allow twice
 * that, plus a minute. Downloads need nothing: the SDK bounds only their
 * headers by `timeoutMs`.
 */
export function uploadTimeoutMs(bytes: number): number {
  const serverBoundMs = Math.max(60_000, Math.ceil((bytes / (256 * 1024)) * 1000));
  return 60_000 + 2 * serverBoundMs;
}

/** Largest raw chunk per exec on the write fallback: its base64 stays well under MAX_ARG_STRLEN (128 KiB). */
const WRITE_CHUNK_BYTES = 64 * 1024;

/**
 * Prefix of the variables that carry the user's `env` values in the exec
 * request. The values never appear in argv; INNER re-exports each under its
 * real name just before the command runs.
 */
export const RESERVED_PREFIX = "__FLUE_COVE_E_";

/**
 * Runs the user's script under bash when the guest has it (else sh), as the
 * leader of a new process group (`setsid -w`) when the guest has setsid,
 * recording `<mode> <pid> <starttime>` in a pid file so the command can be
 * killed later: mode `g` means the pid is a process-group id, `p` a lone pid.
 * Cove's own timeout stops at most the launcher (the direct child, or the
 * process group the command was started in, which setsid leaves) and an
 * aborted request kills nothing; the group kill is what makes `timeoutMs` and
 * abort actually stop the command. For a timeout it comes from the driver's
 * own clock: Cove answers only once nobody holds the command's output open,
 * or after some seconds, and a background command would run on until then.
 * `$1` = inner script, `$2` = pid file, `$3` = user script, `$4` = the names
 * of the user's environment variables (INNER re-exports them), `$5` = not
 * empty when INNER shall write {@link startLine} to stderr as the command
 * begins. That starts the driver's clock: a request can take long to get
 * there, and Cove on a Mac first wakes a paused VM.
 */
const LAUNCH =
  "if command -v bash >/dev/null 2>&1; then s=bash; else s=sh; fi; " +
  'if setsid -w true 2>/dev/null; then exec setsid -w "$s" -c "$1" "$s" "$2" "$3" g "$4" "$5"; ' +
  'else exec "$s" -c "$1" "$s" "$2" "$3" p "$4" "$5"; fi';
export const INNER =
  "__flue_cove_pidfile=$1; __flue_cove_cmd=$2; __flue_cove_mode=$3; __flue_cove_names=$4; __flue_cove_say=$5; set --; " +
  "{ __flue_cove_st=$(sed 's/^.*) //' /proc/$$/stat | cut -d' ' -f20); " +
  'echo "$__flue_cove_mode $$ $__flue_cove_st" > "$__flue_cove_pidfile"; } 2>/dev/null; ' +
  'if [ -e "$__flue_cove_pidfile.kill" ]; then ' +
  'rm -f -- "$__flue_cove_pidfile" "$__flue_cove_pidfile.kill"; exit 125; fi; ' +
  "trap 'rm -f -- \"$__flue_cove_pidfile\"' EXIT; " +
  '[ -z "$__flue_cove_say" ] || echo "$__flue_cove_pidfile started" >&2; ' +
  // The user's variables arrive under reserved names so they cannot touch the
  // launcher or this script (PATH, BASH_ENV, IFS ...); only now, just before
  // the command, do they take their real names.
  `for __flue_cove_n in $__flue_cove_names; do ` +
  `eval "export $__flue_cove_n=\\"\\$${RESERVED_PREFIX}$__flue_cove_n\\"; unset ${RESERVED_PREFIX}$__flue_cove_n"; done; ` +
  "unset __flue_cove_n __flue_cove_names __flue_cove_say; " +
  'eval "$__flue_cove_cmd"';
/**
 * Kill what pid file `$1` records, then drop the file.
 *
 * A command can still be starting when the kill comes (an abort right after
 * the request, or a timeout that stopped only the launcher), so neither side
 * waits on the other: the kill first leaves a `$1.kill` marker, then reads
 * the pid file, while the command writes its pid file, then looks for the
 * marker. Whichever runs second sees the other's write, so either the kill
 * finds a pid or the command finds the marker and exits before running
 * anything. A marker nobody reads is left behind, empty. The marker is
 * created with `true`, not `:`: a failed redirection on a special built-in
 * ends a POSIX shell, and the kill must go on when `/tmp` is full.
 *
 * The leader's start time is read once: a pid that is alive with a
 * different start time is a recycled pid, so leave it alone; no start time
 * means the leader is gone, possibly in the instant since the pid file was
 * read. A group id whose leader is gone is still safe to signal: the kernel
 * does not hand out a pid that is still in use as a process-group id.
 */
export const KILL_GROUP =
  'true > "$1.kill" 2>/dev/null; read -r m p t < "$1" 2>/dev/null; ' +
  'case $p in ""|*[!0-9]*) exit 0;; esac; ' +
  'trap \'rm -f -- "$1" "$1.kill"\' EXIT; [ "$p" -gt 1 ] || exit 0; ' +
  "cur=$(sed 's/^.*) //' \"/proc/$p/stat\" 2>/dev/null | cut -d' ' -f20); " +
  'if [ -n "$cur" ]; then [ -z "$t" ] || [ "$cur" = "$t" ] || exit 0; ' +
  'elif [ "$m" != g ]; then exit 0; fi; ' +
  'if [ "$m" = g ]; then kill -s KILL -- "-$p" 2>/dev/null; else kill -s KILL "$p" 2>/dev/null; fi; exit 0';

// Content and names travel as base64 because Cove drops a command's whole
// output when it is not valid UTF-8.
const READ_B64 = 'base64 < "$1"';
const WRITE_ONE = 'printf %s "$1" | base64 -d > "$2"';
const WRITE_START = 't=$(mktemp) && printf %s "$1" | base64 -d > "$t" && printf %s "$t"';
const WRITE_APPEND = 'printf %s "$1" | base64 -d >> "$2"';
const WRITE_COMMIT = 'cat < "$2" > "$1"; s=$?; rm -f -- "$2"; exit $s';
const WRITE_ABORT = 'rm -f -- "$1"';
/** `<l> <raw mode hex> <size> <mtime>`, where l=1 if the path itself is a symlink. */
const STAT =
  'if [ -L "$1" ]; then l=1; else l=0; fi; s=$(stat -L -c "%f %s %Y" -- "$1") || exit 1; echo "$l $s"';
const EXISTS = 'test -e "$1"';
/** Every entry name, NUL-terminated, base64-encoded so no byte is lost in transit. */
const READDIR =
  'cd -- "$1" || exit 1; for f in * .[!.]* ..?*; do if [ -e "$f" ] || [ -L "$f" ]; then printf "%s\\0" "$f"; fi; done | base64';

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;

function base64Encode(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function base64Decode(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text.replace(/\s+/g, ""), "base64"));
}

/** A Node-style filesystem error, so callers can test `err.code`. */
function fsError(code: "ENOENT", op: string, path: string, detail: string): Error {
  const err = new Error(`${code}: ${detail}, ${op} '${path}'`) as Error & {
    code: string;
    path: string;
  };
  err.code = code;
  err.path = path;
  return err;
}

/**
 * Flue's contract: an option the adapter cannot honour is refused with
 * `SandboxOperationUnsupportedError` before anything changes, never ignored.
 * Every option Flue defines today is honoured; this catches ones it adds later.
 */
function refuseUnknownOptions(
  operation: string,
  options: object | undefined,
  known: readonly string[],
): void {
  if (!options) return;
  const unknown = Object.entries(options)
    .filter(([key, value]) => value !== undefined && !known.includes(key))
    .map(([key]) => key);
  if (unknown.length > 0) {
    throw new SandboxOperationUnsupportedError({ operation, provider: "Cove", options: unknown });
  }
}

function died(operation: string): SandboxDiedError {
  return new SandboxDiedError({ operation, reason: "stopped" });
}

/** True when the API error means the VM is gone or not running. */
function vmGone(status: number, code: string | undefined): boolean {
  return (
    (status === 409 && code === "invalid_state_transition") ||
    (status === 404 && code === "vm_not_found")
  );
}

/**
 * Whether a file-API refusal is one a shell in the guest can still serve.
 * HEAD errors carry no body. A current server names the code in
 * `X-Cove-Error-Code`, which the SDK reads; an older one sends none, so a
 * codeless HEAD 403 or 409 cannot be told from its other causes and falls
 * back too (the exec then reports the real problem, e.g. a VM that is not
 * running). A HEAD 422 is any kind of "not a regular file", which is exactly
 * what the fallback handles.
 */
function canFallBack(
  err: { status: number; code: string | undefined },
  op: "stat" | "download" | "upload",
): boolean {
  switch (err.status) {
    case 400: // a path the API's syntax rules refuse (e.g. "/")
    case 422: // symlink in the path, directory, special file
      return true;
    case 403: // deny-listed path, or a key without files:read / files:write
      return (
        err.code === undefined || err.code === "file_path_denied" || err.code === "scope_denied"
      );
    case 409:
      return err.code === undefined || err.code === "guest_agent_too_old";
    case 413: // HEAD of a file over the transfer cap: the shell can still stat it
      return op === "stat";
    default:
      return false;
  }
}

/** A fresh pid file path, one per launch attempt. */
function newPidFile(): string {
  return `/tmp/.flue-cove-${randomUUID()}.pid`;
}

/**
 * The longest env name accepted: the server allows 256 bytes per name, and the
 * adapter sends each under a prefix of RESERVED_PREFIX.length bytes. Names are
 * ASCII (validateEnvName), so characters are bytes.
 */
const ENV_NAME_MAX = 256 - RESERVED_PREFIX.length;

/**
 * Validate every name in `env` and return it with each value as a string.
 * Names starting with the reserved prefix (any case: INNER's own variables are
 * lowercase) are refused, as is a name too long once prefixed, and a NUL in a
 * value (the server would answer 400).
 */
function checkedEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    validateEnvName(name);
    if (/^__flue_cove_/i.test(name)) {
      throw new TypeError(
        `invalid environment variable name ${JSON.stringify(name)}: names starting with __flue_cove_ (in any case) are reserved for the adapter`,
      );
    }
    if (name.length > ENV_NAME_MAX) {
      throw new TypeError(
        `invalid environment variable name of ${name.length} characters: the longest allowed is ${ENV_NAME_MAX}`,
      );
    }
    const text = String(value);
    if (text.includes("\0")) {
      throw new TypeError(`environment variable ${name}: a value cannot contain a NUL byte`);
    }
    out[name] = text;
  }
  return out;
}

/**
 * Whether the installed `@runcove/sdk` sends the exec request's `env` field.
 * Every published SDK up to 0.5.2 builds the exec body without it. The first
 * release that sends `env` also exports `EXEC_STDIN_MIN_API_VERSION`, which
 * those do not, so its presence is the test.
 */
export function sdkSendsExecEnv(sdk: object = coveSdk): boolean {
  return typeof (sdk as Record<string, unknown>).EXEC_STDIN_MIN_API_VERSION === "number";
}

/**
 * Whether `client` sends the exec request's `env` field. The SDK probe speaks
 * for the client only when the client is an instance of that SDK's own
 * `CoveClient`: a client from another copy (or a double) may be older than
 * the copy flue imported, so it must say so with `sendsExecEnv`.
 */
export function clientSendsExecEnv(client: object, sdk: object = coveSdk): boolean {
  const ctor = (sdk as { CoveClient?: unknown }).CoveClient;
  return typeof ctor === "function" && client instanceof ctor && sdkSendsExecEnv(sdk);
}

/**
 * The argv that launches `script` under {@link LAUNCH}, recording its pid in
 * `pidFile`. `saysStart`: it writes {@link startLine} to stderr first.
 */
function launchArgv(
  script: string,
  pidFile: string,
  envNames: string[] = [],
  saysStart = false,
): string[] {
  const say = saysStart ? "y" : "";
  return ["sh", "-c", LAUNCH, "sh", INNER, pidFile, script, envNames.join(" "), say];
}

/** What INNER says on stderr as the command begins; the pid file's name is random. */
function startLine(pidFile: string): string {
  return `${pidFile} started\n`;
}

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export class CoveSandboxDriver implements SandboxDriver {
  readonly #client: CoveExecClient;
  readonly #vm: string;
  readonly #files: CoveFiles | undefined;
  readonly #onOutput: CoveDriverOptions["onOutput"];
  readonly #secrets: InjectSelector | undefined;
  readonly #sendsEnv: boolean;
  /** The key lacks files:read (or files:write): skip the API from then on. */
  #readScopeDenied = false;
  #writeScopeDenied = false;
  /**
   * Whether the server serves the file API at all. Its routes are newer than
   * some servers still in use, which answer every `/files` request with
   * their router's bare 404. `unknown` until a call proves it either way.
   */
  #fileRoute: "unknown" | "present" | "absent" = "unknown";
  /** The one in-flight probe for {@link #fileRoute}, shared by concurrent callers. */
  #routeProbe: Promise<"unknown" | "present" | "absent"> | undefined;

  constructor(client: CoveExecClient, vm: string, options: CoveDriverOptions = {}) {
    this.#client = client;
    this.#vm = vm;
    this.#files = options.files;
    this.#onOutput = options.onOutput;
    this.#secrets = options.secrets;
    this.#sendsEnv = options.sendsExecEnv ?? clientSendsExecEnv(client);
  }

  /** The VM this driver targets. */
  get vm(): string {
    return this.#vm;
  }

  /**
   * What the driver knows about the server's file route: `present`,
   * `absent` (file operations then run over exec), or `unknown` until a
   * file-API call or the route probe has answered.
   */
  get fileRoute(): "unknown" | "present" | "absent" {
    return this.#fileRoute;
  }

  // ─── exec ────────────────────────────────────────────────────────────────

  async exec(command: string, options: ExecOptions = {}): Promise<ShellResult> {
    refuseUnknownOptions("exec", options, ["cwd", "env", "timeoutMs", "signal"]);
    const env = options.env === undefined ? undefined : checkedEnv(options.env);
    const script = buildScript(command, {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    if (this.#secrets) {
      // Cove's secrets route has no `env` field, and the only other way to
      // reach the command is to write the values into its argv, where the
      // guest's process list shows them. Refuse rather than leak.
      if (env !== undefined && Object.keys(env).length > 0) {
        throw new TypeError(
          "exec: `env` cannot be combined with the `secrets` option, because the secrets route has no environment field and values written into the command would show in the guest's process list; pass tokens through `secrets` instead",
        );
      }
      return this.#execWithSecrets(script, options);
    }
    const sent = env !== undefined && Object.keys(env).length > 0 ? env : undefined;
    if (sent !== undefined && !this.#sendsEnv) {
      throw new TypeError(
        "exec: `env` needs an @runcove/sdk that sends the exec request's env field, and the installed one cannot, so the command would run without its variables; install an @runcove/sdk release newer than 0.5.2 (the first to send exec env); if this client's SDK is already newer (a client from another copy of the SDK), pass `sendsExecEnv: true`",
      );
    }
    const pidFile = newPidFile();
    return this.#execStreaming(
      launchArgv(
        script,
        pidFile,
        sent === undefined ? [] : Object.keys(sent),
        options.timeoutMs !== undefined,
      ),
      pidFile,
      options,
      sent,
    );
  }

  async #execStreaming(
    argv: string[],
    pidFile: string,
    options: ExecOptions,
    env: Record<string, string> | undefined,
  ): Promise<ShellResult> {
    const timeoutSecs = timeoutSecsFor(options.timeoutMs);
    let stdout = "";
    let stderr = "";
    // The launcher gives the command a process group of its own, which Cove's
    // own kill doesn't have to reach, so the whole group is killed from here:
    // by this clock, or when Cove's answer comes first. Once only, because a
    // second kill would find no pid file and leave its marker behind.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killed: Promise<void> | undefined;
    const kill = (): Promise<void> => {
      killed ??= this.#killGroup(pidFile);
      return killed;
    };
    // Stderr is held back until the start line is in it, which isn't passed on.
    const line = startLine(pidFile);
    let held: string | undefined = timeoutSecs === undefined ? undefined : "";
    const addStderr = (data: string): void => {
      if (data === "") return;
      stderr += data;
      this.#emit(data, "stderr");
    };
    const takeStderr = (data: string): void => {
      if (held === undefined || timeoutSecs === undefined) {
        addStderr(data);
        return;
      }
      held += data;
      const at = held.indexOf(line);
      if (at < 0) return;
      const rest = held.slice(0, at) + held.slice(at + line.length);
      held = undefined;
      const delay = timeoutSecs * 1000 + KILL_AFTER_DEADLINE_MS;
      timer = setTimeout(() => void kill(), Math.min(delay, MAX_TIMER_MS));
      addStderr(rest);
    };
    // The timeout(1) convention is a result with exit code 124.
    const timedOut = async (secs: number): Promise<ShellResult> => {
      await kill();
      const note = `command timed out after ${secs}s (Cove exec timeout)`;
      return { stdout, stderr: withNote(stderr, note), exitCode: 124 };
    };
    try {
      const stream = this.#stream(
        {
          command: argv,
          ...(timeoutSecs !== undefined ? { timeoutSecs } : {}),
          // The request's `env` is the process environment, not argv. Values
          // go under reserved names (INNER renames them), so the user's PATH,
          // BASH_ENV and the like cannot affect the launcher.
          ...(env !== undefined
            ? {
                env: Object.fromEntries(
                  Object.entries(env).map(([k, v]) => [RESERVED_PREFIX + k, v]),
                ),
              }
            : {}),
        },
        options.signal,
      );
      for await (const ev of stream) {
        if (ev.kind !== "stdout" && ev.kind !== "stderr" && held !== undefined) {
          addStderr(held); // the command never began
          held = undefined;
        }
        switch (ev.kind) {
          case "stdout":
            stdout += ev.data;
            this.#emit(ev.data, "stdout");
            break;
          case "stderr":
            takeStderr(ev.data);
            break;
          case "exit":
            // Cove ends a command it stopped at `timeout_secs` with exit code
            // 124 and `timedOut`; a command may also exit 124 by itself. After
            // our kill the launcher's own exit code can come first.
            if (timeoutSecs !== undefined && (ev.timedOut === true || killed !== undefined)) {
              return await timedOut(timeoutSecs);
            }
            return { stdout, stderr, exitCode: ev.code };
          case "paused":
            throw died("exec");
          case "error":
            // An older Cove reports an expired timeout_secs as an error event.
            if (timeoutSecs !== undefined && /command timed out/i.test(ev.error)) {
              return await timedOut(timeoutSecs);
            }
            throw new Error(`Cove exec on ${this.#vm} failed: ${ev.error}`);
        }
      }
      throw new Error(`Cove exec on ${this.#vm} ended without an exit status`);
    } catch (err) {
      throw this.#execFailure(err, pidFile, options.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async #execWithSecrets(script: string, options: ExecOptions): Promise<ShellResult> {
    // Each attempt gets its own pid file: a deadline kill aimed at one attempt
    // leaves a `.kill` marker beside its pid file, which a retry sharing the
    // file would find and exit 125 on, having run nothing.
    // Set by the first attempt, before anything that can fail reads it.
    let pidFile!: string;
    const selector = this.#secrets as InjectSelector;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // setTimeout fires at once for delays beyond 2^31-1 ms; clamp instead.
    const delay =
      options.timeoutMs === undefined
        ? undefined
        : Math.min(Math.max(0, options.timeoutMs), MAX_TIMER_MS);
    try {
      const out = await withRateLimitRetry(
        async () => {
          // The deadline starts when a request goes out: a 429'd attempt ran
          // nothing, so its timer must not survive into the backoff and fire
          // a kill that would find the retry's pid file.
          timedOut = false;
          const attemptPidFile = newPidFile();
          pidFile = attemptPidFile;
          if (delay !== undefined) {
            timer = setTimeout(() => {
              timedOut = true;
              void this.#killGroup(attemptPidFile);
            }, delay);
          }
          try {
            return await this.#client.vms.execWithSecrets(
              this.#vm,
              { command: launchArgv(script, attemptPidFile), selector },
              options.signal ? { signal: options.signal } : {},
            );
          } catch (err) {
            if (isRateLimited(err)) {
              clearTimeout(timer);
              // The deadline passed while this attempt was waiting for its
              // answer: the refused attempt ran nothing, and a retry would
              // start a command already out of time. Report the timeout.
              if (timedOut) return { stdout: "", stderr: "", exit_code: 124 };
              timedOut = false;
            }
            throw err;
          }
        },
        options.signal ? { signal: options.signal } : {},
      );
      if (timedOut) {
        return {
          stdout: out.stdout,
          stderr: withNote(
            out.stderr,
            `command timed out after ${options.timeoutMs}ms (enforced by flue-cove)`,
          ),
          exitCode: 124,
        };
      }
      return { stdout: out.stdout, stderr: out.stderr, exitCode: out.exit_code };
    } catch (err) {
      throw this.#execFailure(err, pidFile, options.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Map an exec failure; on a caller abort, also kill the orphaned guest command. */
  #execFailure(err: unknown, pidFile: string, signal: AbortSignal | undefined): unknown {
    // Cove does not stop a command when its request goes away:
    // on a caller abort, or the SDK's own request deadline (`CoveTimeoutError`,
    // or `TimeoutError` from an older SDK copy), kill the group out of band.
    // The caller has already been released, so nobody waits on this.
    if (signal?.aborted || isDeadline(err)) {
      void this.#killGroup(pidFile);
      return err;
    }
    const http = apiErrorStatus(err);
    if (http && vmGone(http.status, http.code)) return died("exec");
    return err;
  }

  /**
   * `client.vms.exec`, retried while Cove answers 429. The rate limiter
   * refuses before the command starts, so no event has been seen when it does.
   */
  async *#stream(
    opts: { command: string[]; timeoutSecs?: number; env?: Record<string, string> },
    signal: AbortSignal | undefined,
  ): AsyncGenerator<ExecEvent> {
    let waited = 0;
    for (let retry = 0; ; retry++) {
      let started = false;
      try {
        for await (const ev of this.#client.vms.exec(this.#vm, opts, signal ? { signal } : {})) {
          started = true;
          yield ev;
        }
        return;
      } catch (err) {
        if (started || !isRateLimited(err) || retry >= RATE_LIMIT_RETRIES) throw err;
        const delay = retryDelayMs(err, retry);
        if (waited + delay > MAX_TOTAL_RETRY_WAIT_MS) throw err;
        waited += delay;
        await abortableSleep(delay, signal);
      }
    }
  }

  #emit(chunk: string, stream: OutputStream): void {
    if (!this.#onOutput) return;
    try {
      this.#onOutput(chunk, stream);
    } catch {
      // An observer must not be able to break the command it observes.
    }
  }

  async #killGroup(pidFile: string): Promise<void> {
    try {
      await this.#run("kill", ["sh", "-c", KILL_GROUP, "sh", pidFile]);
    } catch {
      // Best effort: a VM that is gone has nothing left to kill.
    }
  }

  /** Run a helper command (argv, no user env/cwd) and collect its output. */
  async #run(operation: string, argv: string[]): Promise<RunResult> {
    let stdout = "";
    let stderr = "";
    try {
      for await (const ev of this.#stream({ command: argv }, undefined)) {
        if (ev.kind === "stdout") stdout += ev.data;
        else if (ev.kind === "stderr") stderr += ev.data;
        else if (ev.kind === "exit") return { stdout, stderr, exitCode: ev.code };
        else if (ev.kind === "paused") throw died(operation);
        else throw new Error(`Cove exec on ${this.#vm} failed during ${operation}: ${ev.error}`);
      }
    } catch (err) {
      const http = apiErrorStatus(err);
      if (http && vmGone(http.status, http.code)) throw died(operation);
      throw err;
    }
    throw new Error(`Cove exec on ${this.#vm} ended without an exit status during ${operation}`);
  }

  /** Run a helper command that must succeed. */
  async #must(operation: string, path: string, argv: string[]): Promise<string> {
    const res = await this.#run(operation, argv);
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || `exit status ${res.exitCode}`;
      if (
        /no such file or directory|can't open|cannot open|can't cd/i.test(detail) &&
        !/exists/i.test(detail)
      ) {
        throw fsError("ENOENT", operation, path, detail);
      }
      throw new Error(`${operation} '${path}' failed in Cove VM ${this.#vm}: ${detail}`);
    }
    return res.stdout;
  }

  /** The file client for reads (stat, download) or writes, or `undefined` to use exec. */
  #filesFor(direction: "read" | "write"): CoveFiles | undefined {
    if (this.#fileRoute === "absent") return undefined;
    if (direction === "read" ? this.#readScopeDenied : this.#writeScopeDenied) return undefined;
    return this.#files;
  }

  /** A file-API call that answered: the route exists. */
  #routeSeen(): void {
    this.#fileRoute = "present";
  }

  /**
   * Whether the server lacks the file route, for a HEAD that answered a bare
   * 404. A HEAD error has no body; a server with the route names its code in
   * `X-Cove-Error-Code` unless it predates that header, so a codeless 404 may
   * be a missing file, a missing VM or a missing route. A server with the route answers 404 only
   * after it has found the VM, and refuses the path `/` (an empty component)
   * with 400 before any guest call; a server without it answers its
   * router's bare 404 to that probe too. Probed once per driver. A probe that
   * gets no HTTP answer decides nothing and is tried again next time.
   */
  async #routeAbsent(files: CoveFiles): Promise<boolean> {
    if (this.#fileRoute !== "unknown") return this.#fileRoute === "absent";
    this.#routeProbe ??= (async () => {
      try {
        await withRateLimitRetry(() => files.stat(this.#vm, "/"), FILE_RETRY);
        return "present" as const;
      } catch (err) {
        // Only the two answers that settle it are recorded. With the route,
        // `admit()` refuses `/` (an empty component) with 400 once the VM is
        // found, before any guest call, so no 409 can come first. Without it,
        // the router's bare 404. Anything else (no answer, a 429 or 503 past
        // the retries, a proxy's 5xx, a 401, a 403 from the scope gate in
        // front of every route) says nothing about the route: probe again
        // next time.
        const http = apiErrorStatus(err);
        if (http?.status === 400) return "present" as const;
        if (http?.status === 404 && http.code === undefined) return "absent" as const;
        return "unknown" as const;
      }
    })();
    const found = await this.#routeProbe;
    this.#routeProbe = undefined;
    if (found !== "unknown" && this.#fileRoute === "unknown") this.#fileRoute = found;
    return this.#fileRoute === "absent";
  }

  /** Classify a file-API failure: rethrow as the right error, or return to fall back. */
  #fileFailure(
    err: unknown,
    op: "stat" | "download" | "upload",
    operation: string,
    path: string,
  ): void {
    const http = fileErrorStatus(err);
    if (!http) {
      // A 200 the SDK refused to trust (no Content-Length, or a compressed
      // body whose length no longer counts its bytes): the shell can still
      // stat and read the file. A truncated download is never one of these.
      if (op !== "upload" && isPlainCoveError(err)) return;
      throw err;
    }
    // Only the file route's own handlers send these codes. Not 401 or
    // `scope_denied` (the auth gate in front of every route), not
    // `vm_not_found` or `unavailable` (other handlers send them too).
    if (http.code !== undefined && FILE_ROUTE_CODES.has(http.code)) this.#routeSeen();
    // A GET or PUT 404 from a server with the file route always names what is
    // missing (`vm_not_found` or `file_not_found`); one with no code is the
    // router of a server that predates the route. Use exec from now on.
    if (op !== "stat" && http.status === 404 && http.code === undefined) {
      this.#fileRoute = "absent";
      return;
    }
    if (vmGone(http.status, http.code)) throw died(operation);
    // A codeless HEAD 404 (a server without `X-Cove-Error-Code`) may also
    // mean the VM is gone; reporting ENOENT then is the closest honest answer
    // (the next exec will say more). With the header, `vm_not_found` is
    // handled above.
    if (http.status === 404) throw fsError("ENOENT", operation, path, "no such file or directory");
    if (http.status === 403 && http.code === "scope_denied") {
      if (op === "upload") this.#writeScopeDenied = true;
      else this.#readScopeDenied = true;
    }
    if (!canFallBack(http, op)) throw err;
  }

  // ─── files ───────────────────────────────────────────────────────────────

  async readFile(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFileBuffer(path));
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const files = this.#filesFor("read");
    if (files) {
      try {
        const bytes = await withRateLimitRetry(
          () => files.downloadBytes(this.#vm, path),
          FILE_RETRY,
        );
        this.#routeSeen();
        return bytes;
      } catch (err) {
        this.#fileFailure(err, "download", "readFile", path);
      }
    }
    return base64Decode(await this.#must("readFile", path, ["sh", "-c", READ_B64, "sh", path]));
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<void> {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const files = this.#filesFor("write");
    if (files) {
      try {
        const timeoutMs = uploadTimeoutMs(bytes.byteLength);
        await withRateLimitRetry(
          () => files.upload(this.#vm, path, bytes, { timeoutMs }),
          FILE_RETRY,
        );
        this.#routeSeen();
        return;
      } catch (err) {
        this.#fileFailure(err, "upload", "writeFile", path);
      }
    }
    await this.#writeOverExec(path, bytes);
  }

  async #writeOverExec(path: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength <= WRITE_CHUNK_BYTES) {
      await this.#must("writeFile", path, ["sh", "-c", WRITE_ONE, "sh", base64Encode(bytes), path]);
      return;
    }
    // Stage the chunks in a temp file, then copy it over the target in one
    // step. `cat >` writes through a symlink and keeps the target's mode,
    // which is what Node's fs.writeFile does.
    const first = bytes.subarray(0, WRITE_CHUNK_BYTES);
    const tmp = (
      await this.#must("writeFile", path, ["sh", "-c", WRITE_START, "sh", base64Encode(first)])
    ).trim();
    try {
      for (let off = WRITE_CHUNK_BYTES; off < bytes.byteLength; off += WRITE_CHUNK_BYTES) {
        const chunk = bytes.subarray(off, off + WRITE_CHUNK_BYTES);
        await this.#must("writeFile", path, [
          "sh",
          "-c",
          WRITE_APPEND,
          "sh",
          base64Encode(chunk),
          tmp,
        ]);
      }
      await this.#must("writeFile", path, ["sh", "-c", WRITE_COMMIT, "sh", path, tmp]);
    } catch (err) {
      await this.#run("writeFile", ["sh", "-c", WRITE_ABORT, "sh", tmp]).catch(() => undefined);
      throw err;
    }
  }

  async stat(path: string): Promise<FileStat> {
    const files = this.#filesFor("read");
    if (files) {
      try {
        const info = await withRateLimitRetry(() => files.stat(this.#vm, path), FILE_RETRY);
        this.#routeSeen();
        // A 200 means a regular file with no symlink anywhere in its path.
        // The modification time comes from `Last-Modified` (whole seconds);
        // a server that predates it sends none, and mtime is then left out
        // rather than invented.
        const st: FileStat = { isFile: true, isDirectory: false, isSymbolicLink: false };
        if (Number.isFinite(info.size)) st.size = info.size;
        const mtime = info.mtime;
        if (mtime instanceof Date && Number.isFinite(mtime.getTime())) st.mtime = mtime;
        return st;
      } catch (err) {
        // A bare HEAD 404 on a server without the file route: ask the shell.
        if (!(isBare404(err) && (await this.#routeAbsent(files)))) {
          this.#fileFailure(err, "stat", "stat", path);
        }
      }
    }
    const out = (await this.#must("stat", path, ["sh", "-c", STAT, "sh", path])).trim();
    const [link, modeHex, size, mtime] = out.split(" ");
    const mode = Number.parseInt(modeHex ?? "", 16);
    if (!Number.isFinite(mode)) {
      throw new Error(`stat '${path}' in Cove VM ${this.#vm} returned unreadable output`);
    }
    const st: FileStat = {
      isFile: (mode & S_IFMT) === S_IFREG,
      isDirectory: (mode & S_IFMT) === S_IFDIR,
      isSymbolicLink: link === "1",
    };
    const sizeNum = Number(size);
    if (size !== undefined && Number.isFinite(sizeNum)) st.size = sizeNum;
    const mtimeNum = Number(mtime);
    if (mtime !== undefined && Number.isFinite(mtimeNum)) st.mtime = new Date(mtimeNum * 1000);
    return st;
  }

  async exists(path: string): Promise<boolean> {
    try {
      const files = this.#filesFor("read");
      if (files) {
        try {
          await withRateLimitRetry(() => files.stat(this.#vm, path), FILE_RETRY);
          this.#routeSeen();
          return true;
        } catch (err) {
          // 404 reads as "not there". With a code (`file_not_found`, or
          // `vm_not_found`) it came from the file route itself. A codeless
          // one (a server without `X-Cove-Error-Code`) may
          // also be a server with no file route at all, which the shell then
          // answers for.
          const http = fileErrorStatus(err);
          if (http?.status === 404) {
            if (http.code !== undefined) {
              if (FILE_ROUTE_CODES.has(http.code)) this.#routeSeen();
              return false;
            }
            if (!(await this.#routeAbsent(files))) return false;
          }
          // Anything else (directory, symlink, denied, transport): ask the shell.
        }
      }
      const res = await this.#run("exists", ["sh", "-c", EXISTS, "sh", path]);
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  async readdir(path: string): Promise<string[]> {
    const out = await this.#must("readdir", path, ["sh", "-c", READDIR, "sh", path]);
    const raw = base64Decode(out);
    const names: string[] = [];
    const decoder = new TextDecoder();
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0) {
        names.push(decoder.decode(raw.subarray(start, i)));
        start = i + 1;
      }
    }
    return names;
  }

  async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    refuseUnknownOptions("mkdir", options, ["recursive"]);
    const argv = options?.recursive ? ["mkdir", "-p", "--", path] : ["mkdir", "--", path];
    await this.#must("mkdir", path, argv);
  }

  async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
    refuseUnknownOptions("rm", options, ["recursive", "force"]);
    const flags = `${options?.recursive ? "r" : ""}${options?.force ? "f" : ""}`;
    await this.#must("rm", path, flags ? ["rm", `-${flags}`, "--", path] : ["rm", "--", path]);
  }
}

/** Error codes only the file-transfer handlers send: an answer with one proves the route. */
const FILE_ROUTE_CODES = new Set([
  "file_not_found",
  "file_not_regular",
  "file_path_denied",
  "file_too_large",
]);

/**
 * A 404 with no code: what a missing route answers, or a HEAD error (no body)
 * from a server that predates `X-Cove-Error-Code`.
 */
function isBare404(err: unknown): boolean {
  const http = fileErrorStatus(err);
  return http?.status === 404 && http.code === undefined;
}

function withNote(stderr: string, note: string): string {
  const sep = stderr === "" || stderr.endsWith("\n") ? "" : "\n";
  return `${stderr}${sep}[flue-cove] ${note}\n`;
}
