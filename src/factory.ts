/**
 * Flue `SandboxFactory`s over Cove VMs.
 *
 * - {@link cove}: the pure adapter. Wraps a VM the application already has;
 *   never creates, starts or deletes anything.
 * - {@link coveVms}: the provisioning factory. Finds or creates one VM per
 *   Flue instance id and deletes it when the application calls `release`.
 *   Flue itself never tears a sandbox down; cleanup is the application's job.
 */

import { type Sandbox, type SandboxFactory, sandboxFromDriver } from "@flue/runtime";
import type { CoveClient, CoveClientOptions, SecretSpec, VmState, VmSummary } from "@runcove/sdk";
import { createCoveClient, fromEnv } from "./client.ts";
import { type CoveDriverOptions, type CoveExecClient, CoveSandboxDriver } from "./driver.ts";
import { apiErrorStatus } from "./errors.ts";
import { type CoveFiles, filesFor } from "./files.ts";
import { withRateLimitRetry } from "./retry.ts";

/** How long the clean-up after a failed create may take. */
const CLEAN_UP_MS = 60_000;

/**
 * Run `work`, which may be several requests in a row, and give it up after `ms`. A client may have
 * no limit of its own (`fromEnv()` sets none), and would wait for good for a server that is silent.
 */
async function within<T>(
  ms: number,
  work: (limit: { timeoutMs: number; signal: AbortSignal }) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  const why = new Error(`Cove did not answer within ${ms} ms`);
  const timer = setTimeout(() => stop.abort(why), ms);
  try {
    return await work({ timeoutMs: ms, signal: stop.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** The part of `CoveClient` the provisioning factory uses. */
export interface CoveProvisioningClient {
  vms: Pick<
    CoveClient["vms"],
    | "iter"
    | "create"
    | "get"
    | "waitForState"
    | "delete"
    | "start"
    | "resume"
    | "wake"
    | "exec"
    | "execWithSecrets"
  >;
  tags: Pick<CoveClient["tags"], "set">;
}

export const DEFAULT_CWD = "/workspace";

/**
 * An SDK API error with this status (and code, when given), recognised by
 * shape so a client from another copy of the SDK classifies the same.
 */
function isStatus(err: unknown, status: number, code?: string): boolean {
  const http = apiErrorStatus(err);
  return http?.status === status && (code === undefined || http.code === code);
}
export const DEFAULT_ID_TAG = "flue-id";

/** Options shared by both factories. */
export interface CoveSandboxOptions
  extends Pick<CoveDriverOptions, "onOutput" | "secrets" | "sendsExecEnv"> {
  /** The sandbox's working directory, created with `mkdir -p` if missing. Default `/workspace`. */
  cwd?: string;
  /**
   * The file-API client. Defaults to the client's own `vms.files` (every
   * `CoveClient` has one). `false` moves all file content over exec.
   */
  files?: CoveFiles | false;
}

type ClientInput = CoveClient | CoveExecClient | CoveProvisioningClient | CoveClientOptions;

function isClientOptions(value: ClientInput): value is CoveClientOptions {
  return !("vms" in value);
}

function resolveFiles(client: object, files: CoveFiles | false | undefined): CoveFiles | undefined {
  if (files === false) return undefined;
  if (files) return files;
  return filesFor(client);
}

function driverOptions(files: CoveFiles | undefined, opts: CoveSandboxOptions): CoveDriverOptions {
  const out: CoveDriverOptions = {};
  if (files) out.files = files;
  if (opts.onOutput) out.onOutput = opts.onOutput;
  if (opts.secrets) out.secrets = opts.secrets;
  if (opts.sendsExecEnv !== undefined) out.sendsExecEnv = opts.sendsExecEnv;
  return out;
}

async function sandboxOn(driver: CoveSandboxDriver, cwd: string): Promise<Sandbox> {
  await driver.mkdir(cwd, { recursive: true });
  return sandboxFromDriver(driver, cwd);
}

/**
 * A `SandboxFactory` over an existing VM. Pass a `CoveClient` (for example
 * from `fromEnv()`) or client options.
 * Every `createSandbox` call, whatever its id, targets `vmName`.
 */
export function cove(
  client: ClientInput,
  vmName: string,
  options: CoveSandboxOptions = {},
): SandboxFactory {
  const resolved = isClientOptions(client) ? createCoveClient(client) : client;
  const cwd = options.cwd ?? DEFAULT_CWD;
  return {
    async createSandbox(): Promise<Sandbox> {
      const files = resolveFiles(resolved, options.files);
      return sandboxOn(new CoveSandboxDriver(resolved, vmName, driverOptions(files, options)), cwd);
    },
  };
}

export interface CoveVmsOptions extends CoveSandboxOptions {
  /** The Cove client. Default: `fromEnv()`, built on first use. */
  client?: CoveClient | CoveProvisioningClient;
  /** Image to create from. Default: the server's default image. */
  image?: string;
  cpus?: number;
  memoryMb?: number;
  diskSizeGb?: number;
  /** Charge the VM to this team's quota instead of the key owner's. */
  team?: string;
  /**
   * Extra tags set on every VM at create. They also narrow the reuse lookup,
   * so two applications that share Flue ids but use different tags never
   * adopt each other's VMs.
   */
  tags?: Record<string, string>;
  /** Tag key that carries the Flue instance id. Default `flue-id`. */
  idTag?: string;
  /**
   * A leak backstop: Cove deletes the VM by itself after this long, even if
   * the application never calls `release`. Sent as `ttl_policy`.
   */
  expiry?: { maxLifetimeSecs: number };
  /** Secrets to inject into the VM at create (`initial_secrets`). */
  initialSecrets?: SecretSpec[];
  /** Find an existing VM tagged with the id before creating one. Default `true`. */
  reuse?: boolean;
  /**
   * Overall budget for a VM to become ready: one deadline for the whole
   * `createSandbox` (finding, reviving, creating), not per wait. Default 300 000 ms.
   */
  readyTimeoutMs?: number;
  /**
   * How long to wait, once a new VM is running, for Cove to apply its initial
   * tags before setting missing ones itself (which needs `tags:write`).
   * Default 30 000 ms.
   */
  tagGraceMs?: number;
  /** How long `release` waits for a deleted VM to disappear. Default 300 000 ms. */
  deleteTimeoutMs?: number;
}

export interface CoveVmsFactory extends SandboxFactory {
  /** Delete the VM for `id` and wait until Cove no longer lists it. */
  release(id: string): Promise<void>;
  /** `release` every id this factory has provisioned or adopted. */
  releaseAll(): Promise<void>;
  /** The VM name this factory resolved for `id`, if any. */
  vmName(id: string): string | undefined;
}

/** States a reusable VM can be brought back to `running` from. */
const REVIVE: Partial<Record<VmState, "start" | "resume" | "wake" | "wait">> = {
  // No `creating`/`pooled`: Cove applies initial tags only once a create has
  // succeeded, so a VM found by its tags is never still creating.
  running: "wait",
  resuming: "wait",
  waking: "wait",
  pausing: "wait",
  stopping: "wait",
  force_stopping: "wait",
  checkpointing: "wait",
  hibernating: "wait",
  stopped: "start",
  paused: "resume",
  hibernated: "wake",
};

/** Prefer a VM that is already running, then one that is closest to it. */
const PREFERENCE: VmState[] = [
  "running",
  "resuming",
  "waking",

  "paused",
  "hibernated",
  "stopped",
];

// Cove's tag value rule: at most 256 characters, no control characters.
const hasControlChar = (value: string): boolean =>
  [...value].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

function checkTagValue(key: string, value: string): void {
  if (value.length === 0 || value.length > 256 || hasControlChar(value)) {
    throw new TypeError(
      `cannot use ${JSON.stringify(value.slice(0, 40))} as the ${key} tag: Cove tag values are 1-256 characters with no control characters`,
    );
  }
}

/**
 * The provisioning factory: one Cove VM per Flue instance id.
 *
 * `createSandbox({ id })` finds a VM tagged `flue-id=<id>` (plus `tags`) and
 * brings it to `running`, or creates one, then returns a sandbox rooted at
 * `cwd`. Concurrent calls for the same id share one provisioning.
 *
 * Construct it ONCE (module scope or app setup), not inside the agent
 * function, so `releaseAll()` sees every VM it provisioned. `release(id)`
 * also works from a fresh factory: it finds the VM by tag.
 */
export function coveVms(options: CoveVmsOptions = {}): CoveVmsFactory {
  const idTag = options.idTag ?? DEFAULT_ID_TAG;
  const cwd = options.cwd ?? DEFAULT_CWD;
  const readyTimeoutMs = options.readyTimeoutMs ?? 300_000;
  const deleteTimeoutMs = options.deleteTimeoutMs ?? 300_000;
  const tagGraceMs = options.tagGraceMs ?? 30_000;
  const extraTags = { ...(options.tags ?? {}) };
  for (const [k, v] of Object.entries(extraTags)) checkTagValue(k, v);

  let client: CoveClient | CoveProvisioningClient | undefined = options.client;
  const getClient = () => {
    client ??= fromEnv();
    return client;
  };

  const rl = <T>(fn: () => Promise<T>): Promise<T> => withRateLimitRetry(fn);
  const inflight = new Map<string, Promise<string>>();
  const started = new Set<string>();
  const resolved = new Map<string, string>();

  const tagsFor = (id: string): Record<string, string> => ({ [idTag]: id, ...extraTags });
  const tagFilter = (id: string): string[] =>
    Object.entries(tagsFor(id)).map(([k, v]) => `${k}=${v}`);

  /** The VMs with the id's tags. `left` is for all the pages of the list together. */
  async function findTagged(id: string, left: () => number): Promise<VmSummary[]> {
    return inTime(left, async (limit) => {
      const found: VmSummary[] = [];
      for await (const vm of getClient().vms.iter({ tag: tagFilter(id) }, limit)) {
        // Defensive: the server drops a malformed filter rather than failing,
        // so check the tags it returns (when it returns them).
        const tags = vm.tags;
        if (!tags || Object.entries(tagsFor(id)).every(([k, v]) => tags[k] === v)) found.push(vm);
      }
      return found;
    });
  }

  /** `work` with what is `left`, repeated after a 429. A limit that ran out is `left`'s own error. */
  async function inTime<T>(left: () => number, work: Parameters<typeof within<T>>[1]): Promise<T> {
    try {
      return await rl(() => within(left(), work));
    } catch (err) {
      if (apiErrorStatus(err) === undefined) left();
      throw err;
    }
  }

  /**
   * One readiness budget per provisioning: every wait gets only what is left
   * of it, re-read on each attempt so 429 retries cannot stretch it.
   */
  function budget(id: string) {
    const deadline = Date.now() + readyTimeoutMs;
    const left = (): number => {
      const ms = deadline - Date.now();
      if (ms <= 0) {
        throw new Error(
          `no Cove VM for ${idTag}=${id} was ready within readyTimeoutMs (${readyTimeoutMs} ms)`,
        );
      }
      return ms;
    };
    return left;
  }

  async function waitFor(name: string, states: VmState[], left: () => number) {
    const vms = getClient().vms;
    try {
      // The signal is for the last look: it starts within the limit and may get no answer.
      return await rl(() =>
        within(left(), (limit) => vms.waitForState(name, states, limit, { timeoutMs: left() })),
      );
    } catch (err) {
      if (isStatus(err, 404)) throw err;
      left(); // turn a budget overrun into the readiness error
      throw err;
    }
  }

  async function waitRunning(name: string, left: () => number): Promise<void> {
    const vm = await waitFor(name, ["running", "failed", "deleted"], left);
    if (vm.state !== "running") {
      throw new Error(`Cove VM ${name} did not reach running (state: ${vm.state})`);
    }
  }

  /** States a VM rests in; anything else is on its way somewhere. */
  const SETTLED: VmState[] = ["running", "stopped", "paused", "hibernated", "failed", "deleted"];
  const MAX_REVIVE_ROUNDS = 3;

  /**
   * Bring a found VM to running. `false` means it cannot be used (a state
   * that does not revive, or it was deleted meanwhile): try the next one.
   */
  async function revive(vm: VmSummary, left: () => number, round = 0): Promise<boolean> {
    try {
      return await reviveOnce(vm, left, round);
    } catch (err) {
      if (isStatus(err, 404)) return false;
      throw err;
    }
  }

  async function reviveOnce(vm: VmSummary, left: () => number, round: number): Promise<boolean> {
    if (round > MAX_REVIVE_ROUNDS) {
      throw new Error(
        `could not revive Cove VM ${vm.name}: it was still changing state after ${MAX_REVIVE_ROUNDS} retries`,
      );
    }
    const how = REVIVE[vm.state];
    if (!how) return false;
    const vms = getClient().vms;
    if (how === "wait") {
      const settled = await waitFor(vm.name, SETTLED, left);
      if (settled.state === "running") return true;
      return reviveOnce({ ...vm, state: settled.state }, left, round + 1);
    }
    try {
      if (how === "start") await rl(() => vms.start(vm.name, { timeoutMs: left() }));
      else if (how === "resume") await rl(() => vms.resume(vm.name, { timeoutMs: left() }));
      else await rl(() => vms.wake(vm.name, {}, { timeoutMs: left() }));
    } catch (err) {
      if (!isStatus(err, 409, "invalid_state_transition")) throw err;
      // Cove still stores the disk of a VM that was stopped or hibernated a moment ago. That ends by
      // itself, so it is no round. The code is the same as below, but the text always ends so, also
      // when another host of the cluster refuses. When more follows, somebody has to do something.
      if (how !== "resume" && (err as Error).message.endsWith("sync pending to remote storage")) {
        let settled: { state: VmState };
        try {
          await new Promise((r) => setTimeout(r, Math.min(2000, left())));
          settled = await waitFor(vm.name, SETTLED, left);
          left();
        } catch (late) {
          throw isStatus(late, 404) ? late : err; // the time is up: Cove's reason says more
        }
        if (settled.state === "running") return true;
        return reviveOnce({ ...vm, state: settled.state }, left, round);
      }
      // Someone else moved the VM first (another process reviving it, or
      // hibernating it). Give that transition a moment (Cove has no
      // "starting" state, so a VM being started can still read "stopped"),
      // wait until it settles, then revive from there.
      await new Promise((r) => setTimeout(r, Math.min(250 * (round + 1), left())));
      const settled = await waitFor(vm.name, SETTLED, left);
      if (settled.state === "running") return true;
      // Still as it was, and tried before: Cove will not do it, and its error says why. A start gets
      // all the rounds, because a VM that someone else is starting also reads "stopped".
      const last = { wake: 1, start: MAX_REVIVE_ROUNDS, resume: Infinity }[how];
      if (settled.state === vm.state && round >= last) throw err;
      return reviveOnce({ ...vm, state: settled.state }, left, round + 1);
    }
    await waitRunning(vm.name, left);
    return true;
  }

  async function provision(id: string): Promise<string> {
    checkTagValue(idTag, id);
    const vms = getClient().vms;
    const left = budget(id);
    if (options.reuse !== false) {
      const candidates = (await findTagged(id, left))
        .filter((vm) => REVIVE[vm.state] !== undefined)
        .sort((a, b) => rank(a.state) - rank(b.state));
      for (const vm of candidates) {
        if (await revive(vm, left)) return vm.name;
      }
    }
    // When the limit runs out here, the VM may be made all the same, and its name is not known. It
    // carries its tags from the start, so the next call finds it, and so does `release`.
    const create = (limit: { timeoutMs: number }) =>
      vms.create(
        {
          ...(options.image !== undefined ? { image: options.image } : {}),
          ...(options.cpus !== undefined ? { cpus: options.cpus } : {}),
          ...(options.memoryMb !== undefined ? { memory_mb: options.memoryMb } : {}),
          ...(options.diskSizeGb !== undefined ? { disk_size_gb: options.diskSizeGb } : {}),
          ...(options.team !== undefined ? { team: options.team } : {}),
          initial_tags: tagsFor(id),
          ...(options.expiry
            ? { ttl_policy: { max_lifetime_secs: options.expiry.maxLifetimeSecs } }
            : {}),
          ...(options.initialSecrets ? { initial_secrets: options.initialSecrets } : {}),
        },
        limit,
      );
    const { name } = await retryReservedName(() => create({ timeoutMs: left() })).catch((err) => {
      if (apiErrorStatus(err) === undefined) left();
      throw err;
    });
    try {
      const vm = await waitFor(name, ["running", "failed"], left);
      if (vm.state === "failed") throw new Error(`Cove VM ${name} failed to start`);
      await ensureTags(name, tagsFor(id), left);
    } catch (err) {
      // We created it; don't leave a broken VM behind.
      await deleteAndWait(name, Math.min(deleteTimeoutMs, CLEAN_UP_MS)).catch(() => undefined);
      throw err;
    }
    return name;
  }

  /**
   * A current Cove server writes `initial_tags` before the VM first reads as
   * `running`, all of them or none (a create whose tags cannot be written
   * fails and the VM is removed). An older server applied them after the
   * create, best effort, logging a tag that failed. Without its tags a VM is
   * invisible to reuse and to `release` from another process, so check them
   * and set any that are missing (needs `tags:write`): against a current
   * server this finds nothing to do.
   */
  async function ensureTags(
    name: string,
    wanted: Record<string, string>,
    left: () => number,
  ): Promise<void> {
    const c = getClient();
    const missing = (have: Record<string, string>) =>
      Object.entries(wanted).some(([k, v]) => have[k] !== v);
    // An older cove-server applied initial_tags only after the whole create
    // finished, after the VM already reported running (about 0.1-0.2 s later
    // on a dev server). Give it the grace period before stepping in.
    const deadline = Date.now() + tagGraceMs;
    const look = async () => (await rl(() => c.vms.get(name, { timeoutMs: left() }))).tags ?? {};
    let have = await look();
    while (missing(have) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(250, Math.max(0, deadline - Date.now()))));
      have = await look();
    }
    for (const [key, value] of Object.entries(wanted)) {
      if (have[key] === value) continue;
      try {
        await rl(() => c.tags.set(name, key, value, { timeoutMs: left() }));
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new Error(`Cove VM ${name} is missing its ${key} tag and setting it failed: ${why}`);
      }
    }
  }

  async function ensure(id: string): Promise<string> {
    let pending = inflight.get(id);
    if (!pending) {
      // Remember the id even if provisioning fails: a create the server
      // accepted but whose answer was lost still leaves a VM to release.
      started.add(id);
      pending = provision(id).then((name) => {
        resolved.set(id, name);
        return name;
      });
      inflight.set(id, pending);
      const clear = () => {
        if (inflight.get(id) === pending) inflight.delete(id);
      };
      pending.then(clear, clear);
    }
    return pending;
  }

  async function deleteAndWait(name: string, limitMs = deleteTimeoutMs): Promise<void> {
    const vms = getClient().vms;
    const deadline = Date.now() + limitMs;
    const limit = () => ({ timeoutMs: Math.max(1000, deadline - Date.now()) });
    try {
      await rl(() => vms.delete(name, limit()));
    } catch (err) {
      if (isStatus(err, 404)) return;
      throw err;
    }
    for (;;) {
      try {
        const vm = await rl(() => vms.get(name, limit()));
        if (vm.state === "deleted") return;
      } catch (err) {
        if (isStatus(err, 404)) return;
        throw err;
      }
      if (Date.now() > deadline) {
        throw new Error(`Cove VM ${name} was still present ${limitMs} ms after delete`);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  async function release(id: string): Promise<void> {
    await inflight.get(id)?.catch(() => undefined);
    // The VM this factory resolved, plus any other VM carrying the id's tags
    // (another process, or an earlier run, may have created one).
    const found = await findTagged(id, () => deleteTimeoutMs);
    const names = new Set(found.map((vm) => vm.name));
    const known = resolved.get(id);
    if (known) names.add(known);
    await Promise.all([...names].map((name) => deleteAndWait(name)));
    resolved.delete(id);
    started.delete(id);
  }

  return {
    async createSandbox({ id }): Promise<Sandbox> {
      const name = await ensure(id);
      const c = getClient();
      const files = resolveFiles(c, options.files);
      return sandboxOn(new CoveSandboxDriver(c, name, driverOptions(files, options)), cwd);
    },
    release,
    async releaseAll(): Promise<void> {
      const ids = new Set([...resolved.keys(), ...inflight.keys(), ...started]);
      const results = await Promise.allSettled([...ids].map(release));
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed.length > 0) {
        throw new AggregateError(
          failed.map((r) => r.reason),
          `releaseAll: ${failed.length} of ${ids.size} VMs could not be deleted`,
        );
      }
    },
    vmName: (id) => resolved.get(id),
  };
}

/**
 * Create, retrying 429s, and retrying (a few times) the 400 Cove answers when
 * the name it generated is already reserved, by a leftover from an earlier
 * VM of that name: each attempt gets a fresh generated name. Any other 400 is final.
 */
async function retryReservedName<T>(create: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withRateLimitRetry(create);
    } catch (err) {
      const reserved = isStatus(err, 400) && /name is reserved/i.test((err as Error).message);
      if (!reserved || attempt >= 3) throw err;
    }
  }
}

function rank(state: VmState): number {
  const i = PREFERENCE.indexOf(state);
  return i === -1 ? PREFERENCE.length : i;
}
