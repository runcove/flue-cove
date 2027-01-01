import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ConflictError,
  CoveAPIError,
  CoveClient,
  CoveConnectionError,
  CoveError,
  type CreateVmRequest,
  type ExecEvent,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  type VmState,
  type VmSummary,
} from "@runcove/sdk";
import { type CoveProvisioningClient, cove, coveVms } from "../src/factory.ts";
import type { CoveFiles } from "../src/files.ts";

interface FakeVm {
  name: string;
  state: VmState;
  tags: Record<string, string>;
}

/**
 * An in-memory Cove control plane: create is async (creating → running after
 * a tick), delete is async (deleting → gone), exec always exits 0 and is
 * recorded. `createOutcome` can make creates fail.
 */
function fakeCove(
  opts: {
    createOutcome?: "running" | "failed";
    createDelayMs?: number;
    /** Like the server: initial tags land only after the VM is created. `false` drops them. */
    applyTags?: boolean;
    /** The create was accepted, but the response never arrived. */
    createTransportError?: boolean;
    /** How long after `running` the server applies the initial tags (default 20 ms). */
    tagDelayMs?: number;
    tagSetFails?: boolean;
  } = {},
) {
  const vms = new Map<string, FakeVm>();
  const log: string[] = [];
  const creates: CreateVmRequest[] = [];
  const execs: Array<{ vm: string; command: string[] }> = [];
  let seq = 0;
  const waits: number[] = [];

  const get = async (name: string) => {
    const vm = vms.get(name);
    if (!vm) throw new NotFoundError(404, `no VM ${name}`, "vm_not_found");
    return { ...vm, image: "img" } as unknown as Awaited<
      ReturnType<CoveProvisioningClient["vms"]["get"]>
    >;
  };

  const client: CoveProvisioningClient = {
    vms: {
      async *iter(params) {
        log.push(`iter ${JSON.stringify(params?.tag)}`);
        const wanted = ([] as string[]).concat(params?.tag ?? []);
        for (const vm of vms.values()) {
          if (
            wanted.every((t) => vm.tags[t.slice(0, t.indexOf("="))] === t.slice(t.indexOf("=") + 1))
          ) {
            yield { name: vm.name, state: vm.state, image: "img", tags: vm.tags } as VmSummary;
          }
        }
      },
      async create(req) {
        creates.push(req);
        const name = req.name ?? `vm-${++seq}`;
        log.push(`create ${name}`);
        vms.set(name, { name, state: "creating", tags: {} });
        setTimeout(() => {
          const vm = vms.get(name);
          if (!vm) return;
          vm.state = opts.createOutcome ?? "running";
          // Like cove-server: the tags land a little after the VM reports running.
          if (vm.state === "running" && opts.applyTags !== false) {
            setTimeout(() => Object.assign(vm.tags, req.initial_tags ?? {}), opts.tagDelayMs ?? 20);
          }
        }, opts.createDelayMs ?? 5);
        if (opts.createTransportError) throw new CoveConnectionError("socket hang up");
        return { name };
      },
      get,
      async waitForState(name, states, o) {
        // Like the SDK: poll get(), throw a CoveError once timeoutMs is spent.
        const deadline = Date.now() + (o?.timeoutMs ?? 300_000);
        waits.push(o?.timeoutMs ?? 300_000);
        for (;;) {
          const vm = await get(name);
          if (states.includes(vm.state)) return vm;
          if (Date.now() >= deadline) throw new CoveError(`VM ${name} still ${vm.state}`);
          await sleep(2);
        }
      },
      async delete(name) {
        log.push(`delete ${name}`);
        const vm = vms.get(name);
        if (!vm) throw new NotFoundError(404, "gone", "vm_not_found");
        vm.state = "deleting";
        setTimeout(() => vms.delete(name), 10);
      },
      async start(name) {
        log.push(`start ${name}`);
        const vm = vms.get(name);
        if (vm) setTimeout(() => (vm.state = "running"), 2);
      },
      async resume(name) {
        log.push(`resume ${name}`);
        const vm = vms.get(name);
        if (vm) setTimeout(() => (vm.state = "running"), 2);
      },
      async wake(name) {
        log.push(`wake ${name}`);
        const vm = vms.get(name);
        if (vm) setTimeout(() => (vm.state = "running"), 2);
      },
      async *exec(vm, o): AsyncGenerator<ExecEvent> {
        execs.push({ vm, command: o.command });
        yield { kind: "exit", code: 0, timedOut: false };
      },
      async execWithSecrets() {
        return { exit_code: 0, stdout: "", stderr: "" };
      },
    },
    tags: {
      async set(name, key, value) {
        log.push(`tag ${name} ${key}=${value}`);
        if (opts.tagSetFails) throw new PermissionDeniedError(403, "no tags:write", "scope_denied");
        const vm = vms.get(name);
        if (!vm) throw new NotFoundError(404, "gone", "vm_not_found");
        vm.tags[key] = value;
      },
    },
  };
  return { client, vms, log, creates, execs, waits };
}

const noFiles: CoveFiles = {
  stat: async () => ({ size: 0, mode: undefined, mtime: undefined }),
  download: async () => ({
    size: 0,
    mode: undefined,
    mtime: undefined,
    body: new Blob([]).stream(),
  }),
  downloadBytes: async () => new Uint8Array(),
  upload: async (_vm, path) => ({ path, size: 0, mode: 0o644, sha256: "" }),
};

describe("coveVms: provisioning", () => {
  it("creates a VM tagged with the id, waits for running, and mkdir -p's the cwd", async () => {
    const fake = fakeCove();
    const factory = coveVms({
      client: fake.client,
      files: noFiles,
      image: "ubuntu-2604-slim",
      cpus: 2,
      memoryMb: 2048,
      diskSizeGb: 20,
      tags: { "flue-cove-test": "1" },
      expiry: { maxLifetimeSecs: 3600 },
      initialSecrets: [
        { name: "TOKEN", exposure: "env", lifetime: "persistent", value_b64: "eA==" },
      ],
    });
    const sandbox = await factory.createSandbox({ id: "conv-1" });
    assert.equal(sandbox.cwd, "/workspace");
    assert.deepEqual(fake.creates, [
      {
        image: "ubuntu-2604-slim",
        cpus: 2,
        memory_mb: 2048,
        disk_size_gb: 20,
        initial_tags: { "flue-id": "conv-1", "flue-cove-test": "1" },
        ttl_policy: { max_lifetime_secs: 3600 },
        initial_secrets: [
          { name: "TOKEN", exposure: "env", lifetime: "persistent", value_b64: "eA==" },
        ],
      },
    ]);
    assert.equal(fake.vms.get("vm-1")?.state, "running");
    assert.deepEqual(fake.execs[0]?.command, ["mkdir", "-p", "--", "/workspace"]);
    assert.equal(factory.vmName("conv-1"), "vm-1");
  });

  it("honours a custom cwd", async () => {
    const fake = fakeCove();
    const sandbox = await coveVms({
      client: fake.client,
      files: noFiles,
      cwd: "/srv/app",
    }).createSandbox({
      id: "x",
    });
    assert.equal(sandbox.cwd, "/srv/app");
    assert.deepEqual(fake.execs[0]?.command, ["mkdir", "-p", "--", "/srv/app"]);
  });

  it("a VM that ends in failed throws, and the failed VM is deleted", async () => {
    const fake = fakeCove({ createOutcome: "failed" });
    const factory = coveVms({ client: fake.client, files: noFiles });
    await assert.rejects(factory.createSandbox({ id: "bad" }), /failed/);
    assert.ok(fake.log.includes("delete vm-1"));
  });

  it("rejects an id Cove cannot store as a tag value", async () => {
    const fake = fakeCove();
    const factory = coveVms({ client: fake.client, files: noFiles });
    await assert.rejects(factory.createSandbox({ id: "a\nb" }), /flue-id/);
    await assert.rejects(factory.createSandbox({ id: "x".repeat(257) }), /flue-id/);
    assert.equal(fake.creates.length, 0);
  });
});

describe("coveVms: id dedupe and reuse", () => {
  it("concurrent calls with the same id share one create", async () => {
    const fake = fakeCove({ createDelayMs: 30 });
    const factory = coveVms({ client: fake.client, files: noFiles });
    const [a, b, c] = await Promise.all([
      factory.createSandbox({ id: "same" }),
      factory.createSandbox({ id: "same" }),
      factory.createSandbox({ id: "same" }),
    ]);
    assert.ok(a && b && c);
    assert.equal(fake.creates.length, 1);
  });

  it("different ids get different VMs", async () => {
    const fake = fakeCove();
    const factory = coveVms({ client: fake.client, files: noFiles });
    await Promise.all([factory.createSandbox({ id: "a" }), factory.createSandbox({ id: "b" })]);
    assert.equal(fake.creates.length, 2);
  });

  it("a later call reuses the VM found by tag, even from a fresh factory", async () => {
    const fake = fakeCove();
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "durable" });
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "durable" });
    assert.equal(fake.creates.length, 1);
  });

  it("matches on the extra tags too, so two apps sharing ids do not collide", async () => {
    const fake = fakeCove();
    await coveVms({ client: fake.client, files: noFiles, tags: { app: "one" } }).createSandbox({
      id: "i",
    });
    await coveVms({ client: fake.client, files: noFiles, tags: { app: "two" } }).createSandbox({
      id: "i",
    });
    assert.equal(fake.creates.length, 2);
  });

  it("starts a stopped VM, resumes a paused one and wakes a hibernated one", async () => {
    for (const [state, verb] of [
      ["stopped", "start"],
      ["paused", "resume"],
      ["hibernated", "wake"],
    ] as const) {
      const fake = fakeCove();
      fake.vms.set("old", { name: "old", state, tags: { "flue-id": "z" } });
      await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "z" });
      assert.ok(fake.log.includes(`${verb} old`), `${state} should ${verb}`);
      assert.equal(fake.creates.length, 0);
    }
  });

  it("ignores failed and deleting VMs and creates a new one", async () => {
    const fake = fakeCove();
    fake.vms.set("dead", { name: "dead", state: "failed", tags: { "flue-id": "z" } });
    fake.vms.set("going", { name: "going", state: "deleting", tags: { "flue-id": "z" } });
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "z" });
    assert.equal(fake.creates.length, 1);
  });

  it("reuse: false always creates", async () => {
    const fake = fakeCove();
    const factory = coveVms({ client: fake.client, files: noFiles, reuse: false });
    await factory.createSandbox({ id: "r" });
    await factory.createSandbox({ id: "r" });
    assert.equal(fake.creates.length, 2);
  });
});

describe("coveVms: tags and races", () => {
  it("waits for tags that arrive late, without calling setVmTag", async () => {
    const fake = fakeCove({ tagDelayMs: 150, tagSetFails: true });
    const factory = coveVms({ client: fake.client, files: noFiles, tags: { app: "x" } });
    await factory.createSandbox({ id: "late" });
    assert.deepEqual(fake.vms.get("vm-1")?.tags, { "flue-id": "late", app: "x" });
    assert.deepEqual(
      fake.log.filter((l) => l.startsWith("tag ")),
      [],
    );
  });

  it("sets the tags itself when they never arrive within the grace period", async () => {
    const fake = fakeCove({ applyTags: false });
    const factory = coveVms({
      client: fake.client,
      files: noFiles,
      tags: { app: "x" },
      tagGraceMs: 50,
    });
    await factory.createSandbox({ id: "t" });
    assert.deepEqual(fake.vms.get("vm-1")?.tags, { "flue-id": "t", app: "x" });
    assert.ok(fake.log.includes("tag vm-1 flue-id=t"));
  });

  it("does not re-set tags the server already applied", async () => {
    const fake = fakeCove();
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "t" });
    assert.deepEqual(
      fake.log.filter((l) => l.startsWith("tag ")),
      [],
    );
  });

  it("deletes the VM and throws when the tags cannot be set", async () => {
    const fake = fakeCove({ applyTags: false, tagSetFails: true });
    await assert.rejects(
      coveVms({ client: fake.client, files: noFiles, tagGraceMs: 50 }).createSandbox({ id: "t" }),
      /tag/,
    );
    assert.equal(fake.vms.size, 0);
  });

  it("a concurrent reviver's 409 from start/resume/wake is tolerated", async () => {
    const fake = fakeCove();
    fake.vms.set("old", { name: "old", state: "stopped", tags: { "flue-id": "z" } });
    fake.client.vms.start = async (name) => {
      const vm = fake.vms.get(name);
      if (vm) setTimeout(() => (vm.state = "running"), 5);
      throw new ConflictError(
        409,
        "invalid state transition: starting -> running",
        "invalid_state_transition",
      );
    };
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "z" });
    assert.equal(fake.creates.length, 0);
  });

  it("after a revive 409 it waits for a settled state and revives from there", async () => {
    const fake = fakeCove();
    fake.vms.set("old", { name: "old", state: "stopped", tags: { "flue-id": "h" } });
    fake.client.vms.start = async (name) => {
      // Someone else hibernates it meanwhile; the VM moves through hibernating.
      const vm = fake.vms.get(name);
      if (vm) {
        vm.state = "hibernating";
        setTimeout(() => (vm.state = "hibernated"), 10);
      }
      throw new ConflictError(409, "invalid state transition", "invalid_state_transition");
    };
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "h" });
    assert.ok(fake.log.includes("wake old"));
    assert.equal(fake.vms.get("old")?.state, "running");
    assert.equal(fake.creates.length, 0);
  });

  it("gives up on a VM that keeps changing state, after a bounded number of 409s", async () => {
    const fake = fakeCove();
    fake.vms.set("old", { name: "old", state: "stopped", tags: { "flue-id": "b" } });
    let tries = 0;
    const refuse = (next: "stopped" | "paused") => async (name: string) => {
      tries++;
      const vm = fake.vms.get(name);
      if (vm) vm.state = next;
      throw new ConflictError(409, "invalid state transition", "invalid_state_transition");
    };
    fake.client.vms.start = refuse("paused");
    fake.client.vms.resume = refuse("stopped");
    await assert.rejects(
      coveVms({ client: fake.client, files: noFiles, reuse: true }).createSandbox({ id: "b" }),
      /could not revive .*still changing state/,
    );
    assert.ok(tries > 1 && tries <= 4, `tries=${tries}`);
  });

  it("a VM that Cove will not wake is told soon, in Cove's words, and none is made", async () => {
    const fake = fakeCove();
    fake.vms.set("old", { name: "old", state: "hibernated", tags: { "flue-id": "over" } });
    const why = "the VM's maximum lifetime is over. To keep it, first run `cove expiry old set`";
    let wakes = 0;
    fake.client.vms.wake = async () => {
      wakes++;
      throw new ConflictError(409, why, "invalid_state_transition");
    };
    await assert.rejects(
      coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "over" }),
      (err: Error) => err instanceof ConflictError && err.message.includes(why),
    );
    assert.equal(wakes, 2);
    assert.equal(fake.creates.length, 0);
    assert.equal(fake.vms.get("old")?.state, "hibernated");
  });

  it("a stopped VM that Cove will not start is told in Cove's words, and none is made", async () => {
    const fake = fakeCove();
    fake.vms.set("old", { name: "old", state: "stopped", tags: { "flue-id": "off" } });
    const why = "this VM can't start: its disk is being moved";
    let starts = 0;
    fake.client.vms.start = async () => {
      starts++;
      throw new ConflictError(409, why, "invalid_state_transition");
    };
    await assert.rejects(
      coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "off" }),
      (err: Error) => err instanceof ConflictError && err.message.includes(why),
    );
    assert.ok(starts > 1 && starts <= 4, `starts=${starts}`);
    assert.equal(fake.creates.length, 0);
    assert.equal(fake.vms.get("old")?.state, "stopped");
  });

  /** The mocked seconds until `work` ends. */
  async function seconds(t: TestContext, work: () => Promise<unknown>): Promise<number> {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let passed = 0;
    let ended = false;
    const done = work().finally(() => {
      ended = true;
    });
    done.catch(() => {});
    for (;;) {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      if (ended) break;
      assert.ok(passed < 1000, "it goes on for good");
      t.mock.timers.tick(250);
      passed += 0.25;
    }
    await done;
    return passed;
  }

  for (const [state, call] of [
    ["stopped", "start"],
    ["paused", "resume"],
    ["hibernated", "wake"],
    ["stopping", "get"],
  ] as const) {
    it(`a server that never answers the ${call} of a VM is given up at the limit`, async (t) => {
      const hang = async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (/\/api\/vms(\?|$)/.test(url)) {
          return Response.json({ vms: [{ name: "old", state, tags: { "flue-id": "slow" } }] });
        }
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      };
      const client = new CoveClient({ baseUrl: "https://cove.test", token: "k", fetch: hang });
      const vms = coveVms({ client, files: noFiles });
      const waited = await seconds(t, () =>
        assert.rejects(vms.createSandbox({ id: "slow" }), /300000 ms|timed out/),
      );
      assert.ok(waited >= 299 && waited <= 301, `waited ${waited} s`);
    });
  }

  /** Factory options with a client whose requests get what `answer` says, or silence. */
  function silentWhen(answer: (method: string, url: URL) => unknown) {
    const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const body = answer(init?.method ?? "GET", url);
      if (body !== undefined) return Response.json(body);
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    };
    const client = new CoveClient({ baseUrl: "https://cove.test", token: "k", fetch });
    return { client, files: noFiles } as const;
  }
  const isList = (method: string, url: URL) => method === "GET" && url.pathname === "/api/vms";

  for (const page of ["first", "second"]) {
    it(`a list of VMs whose ${page} page never comes is given up at the limit`, async (t) => {
      const vms = coveVms(
        silentWhen((method, url) =>
          page === "second" && isList(method, url) && !url.searchParams.has("cursor")
            ? { vms: [], next_cursor: "more" }
            : undefined,
        ),
      );
      const waited = await seconds(t, () =>
        assert.rejects(vms.createSandbox({ id: "x" }), /was ready within readyTimeoutMs/),
      );
      assert.ok(waited >= 299 && waited <= 301, `waited ${waited} s`);
    });
  }

  it("a create that is never answered is given up, and the next call finds its VM", async (t) => {
    const made: CreateVmRequest[] = [];
    const base = silentWhen((method, url) => {
      if (isList(method, url)) {
        return {
          vms: made.map((vm) => ({ name: "late", state: "running", tags: vm.initial_tags })),
        };
      }
      if (method === "GET") return { name: "late", state: "running" };
      return undefined;
    });
    const { create } = base.client.vms;
    base.client.vms.create = (req, limit) => {
      made.push(req); // the server makes the VM, and only its answer is lost
      return create.call(base.client.vms, req, limit);
    };
    const vms = coveVms(base);
    const waited = await seconds(t, () =>
      assert.rejects(vms.createSandbox({ id: "x" }), /was ready within readyTimeoutMs/),
    );
    assert.ok(waited >= 299 && waited <= 301, `waited ${waited} s`);
    assert.equal(vms.vmName("x"), undefined);
    // The first command is not what this is about, and gets no answer here.
    vms.createSandbox({ id: "x" }).catch(() => {});
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    assert.equal(vms.vmName("x"), "late");
    assert.equal(made.length, 1);
  });

  it("a server that falls silent at the last look does not stretch the limit", async (t) => {
    const vms = coveVms(
      silentWhen((method, url) => {
        if (isList(method, url)) return { vms: [] };
        if (method === "POST") return { name: "new", state: "creating" };
        return method === "GET" && Date.now() < 295_000
          ? { name: "new", state: "creating" }
          : undefined;
      }),
    );
    const waited = await seconds(t, () =>
      assert.rejects(vms.createSandbox({ id: "x" }), /was ready within readyTimeoutMs/),
    );
    // The clean-up of the VM gets a minute more; the server is silent there too.
    assert.ok(waited >= 359 && waited <= 362, `waited ${waited} s`);
  });

  it("release gives up a server that is silent", async (t) => {
    const vms = coveVms(silentWhen(() => undefined));
    const waited = await seconds(t, () => assert.rejects(vms.release("x"), /did not answer/));
    assert.ok(waited >= 299 && waited <= 301, `waited ${waited} s`);
  });

  for (const [state, call] of [
    ["stopped", "start"],
    ["hibernated", "wake"],
  ] as const) {
    const pending = () =>
      new ConflictError(
        409,
        "conflict: VM old: sync pending to remote storage",
        "invalid_state_transition",
      );

    it(`a ${state} VM whose disk Cove still stores is waited for, and then used`, async (t) => {
      const fake = fakeCove();
      fake.vms.set("old", { name: "old", state, tags: { "flue-id": "s3" } });
      let calls = 0;
      fake.client.vms[call] = async (name: string) => {
        if (++calls <= 5) throw pending();
        const vm = fake.vms.get(name);
        if (vm) vm.state = "running";
      };
      const factory = coveVms({ client: fake.client, files: noFiles });
      assert.equal(await seconds(t, () => factory.createSandbox({ id: "s3" })), 10);
      assert.equal(calls, 6);
      assert.equal(fake.creates.length, 0);
    });

    it(`a ${state} VM whose disk waits for a missing image is told soon`, async (t) => {
      const fake = fakeCove();
      fake.vms.set("old", { name: "old", state, tags: { "flue-id": "s3" } });
      let calls = 0;
      fake.client.vms[call] = async () => {
        calls++;
        const { message } = pending();
        const why = `${message}: the image it was made from (img) cannot be found or used here now`;
        throw new ConflictError(409, why, "invalid_state_transition");
      };
      const factory = coveVms({ client: fake.client, files: noFiles });
      await assert.rejects(
        seconds(t, () => factory.createSandbox({ id: "s3" })),
        /cannot be found or used here/,
      );
      assert.equal(calls, call === "wake" ? 2 : 4);
    });

    it(`a ${state} VM whose disk Cove does not get stored ends in Cove's words`, async (t) => {
      const fake = fakeCove();
      fake.vms.set("old", { name: "old", state, tags: { "flue-id": "s3" } });
      fake.client.vms[call] = async () => {
        throw pending();
      };
      const factory = coveVms({ client: fake.client, files: noFiles });
      await assert.rejects(
        seconds(t, () => factory.createSandbox({ id: "s3" })),
        /VM old: sync pending/,
      );
      assert.equal(fake.creates.length, 0);
    });
  }

  it("a VM that something else wakes at the same moment is used", async () => {
    for (const lastRefusal of [1, 2]) {
      const fake = fakeCove();
      fake.vms.set("old", { name: "old", state: "hibernated", tags: { "flue-id": "race" } });
      let wakes = 0;
      fake.client.vms.wake = async (name) => {
        const vm = fake.vms.get(name);
        if (++wakes === lastRefusal && vm) vm.state = "running";
        throw new ConflictError(409, "invalid state transition", "invalid_state_transition");
      };
      await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "race" });
      assert.equal(wakes, lastRefusal);
      assert.equal(fake.creates.length, 0);
    }
  });

  it("readyTimeoutMs is one overall budget, not one per wait", async () => {
    const fake = fakeCove();
    fake.vms.set("old", { name: "old", state: "stopped", tags: { "flue-id": "slow" } });
    fake.client.vms.start = async () => {
      throw new ConflictError(409, "invalid state transition", "invalid_state_transition");
    };
    const started = Date.now();
    await assert.rejects(
      coveVms({ client: fake.client, files: noFiles, readyTimeoutMs: 300 }).createSandbox({
        id: "slow",
      }),
      /ready/,
    );
    const took = Date.now() - started;
    assert.ok(took < 800, `took ${took} ms for a 300 ms budget`);
    assert.ok(
      fake.waits.every((w) => w <= 300),
      `every wait gets at most the remaining budget: ${fake.waits}`,
    );
  });

  it("a candidate deleted while being revived is skipped, and a new VM is created", async () => {
    const fake = fakeCove();
    fake.vms.set("going", { name: "going", state: "stopping", tags: { "flue-id": "gone" } });
    setTimeout(() => fake.vms.delete("going"), 10);
    const factory = coveVms({ client: fake.client, files: noFiles });
    await factory.createSandbox({ id: "gone" });
    assert.equal(fake.creates.length, 1);
    assert.equal(factory.vmName("gone"), "vm-1");
  });

  it("releaseAll also deletes a VM whose create response was lost", async () => {
    const fake = fakeCove({ createTransportError: true });
    const factory = coveVms({ client: fake.client, files: noFiles });
    await assert.rejects(factory.createSandbox({ id: "lost" }), /socket hang up/);
    await sleep(80); // the server finished creating and tagged it
    await factory.releaseAll();
    assert.equal(fake.vms.size, 0);
  });
});

describe("coveVms: release", () => {
  it("release(id) deletes the VM and waits until it is gone", async () => {
    const fake = fakeCove();
    const factory = coveVms({ client: fake.client, files: noFiles });
    await factory.createSandbox({ id: "r" });
    await factory.release("r");
    assert.equal(fake.vms.size, 0);
    assert.equal(factory.vmName("r"), undefined);
  });

  it("release(id) waits for an in-flight create first", async () => {
    const fake = fakeCove({ createDelayMs: 30 });
    const factory = coveVms({ client: fake.client, files: noFiles });
    const pending = factory.createSandbox({ id: "r" });
    await sleep(1);
    await factory.release("r");
    await pending.catch(() => undefined);
    assert.equal(fake.vms.size, 0);
  });

  it("release(id) finds the VM by tag when this factory never saw it", async () => {
    const fake = fakeCove();
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "elsewhere" });
    await coveVms({ client: fake.client, files: noFiles }).release("elsewhere");
    assert.equal(fake.vms.size, 0);
  });

  it("release(id) deletes every VM tagged with the id, not just the one it resolved", async () => {
    const fake = fakeCove();
    const factory = coveVms({ client: fake.client, files: noFiles });
    await factory.createSandbox({ id: "dup" });
    fake.vms.set("stray", { name: "stray", state: "running", tags: { "flue-id": "dup" } });
    await factory.release("dup");
    assert.equal(fake.vms.size, 0);
  });

  it("retries control-plane calls that Cove refuses with 429", async () => {
    const fake = fakeCove();
    const create = fake.client.vms.create;
    let n = 0;
    fake.client.vms.create = async (req) => {
      if (++n < 3) throw new RateLimitError(429, "HTTP 429: Too Many Requests");
      return create(req);
    };
    const del = fake.client.vms.delete;
    let d = 0;
    fake.client.vms.delete = async (name) => {
      if (++d < 2) throw new RateLimitError(429, "HTTP 429: Too Many Requests");
      return del(name);
    };
    const factory = coveVms({ client: fake.client, files: noFiles });
    await factory.createSandbox({ id: "busy" });
    await factory.release("busy");
    assert.equal(fake.creates.length, 1);
    assert.equal(fake.vms.size, 0);
  });

  it("retries a create whose server-generated name collides with a reserved name", async () => {
    const fake = fakeCove();
    const create = fake.client.vms.create;
    let n = 0;
    fake.client.vms.create = async (req) => {
      if (++n < 2) {
        throw new CoveAPIError(
          400,
          "HTTP 400: VM name invalid: name is reserved: a Warpgate target of that name already exists",
          "validation_failed",
        );
      }
      return create(req);
    };
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "n" });
    assert.equal(n, 2);
  });

  it("does not retry other 400s", async () => {
    const fake = fakeCove();
    let n = 0;
    fake.client.vms.create = async () => {
      n++;
      throw new CoveAPIError(400, "HTTP 400: unknown image", "validation_failed");
    };
    await assert.rejects(
      coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "n" }),
      /unknown image/,
    );
    assert.equal(n, 1);
  });

  it("release of an unknown id is a no-op", async () => {
    const fake = fakeCove();
    await coveVms({ client: fake.client, files: noFiles }).release("never");
    assert.deepEqual(
      fake.log.filter((l) => l.startsWith("delete")),
      [],
    );
  });

  it("releaseAll deletes every VM this factory resolved, and only those", async () => {
    const fake = fakeCove();
    fake.vms.set("unrelated", { name: "unrelated", state: "running", tags: {} });
    const factory = coveVms({ client: fake.client, files: noFiles });
    await Promise.all([factory.createSandbox({ id: "a" }), factory.createSandbox({ id: "b" })]);
    await factory.releaseAll();
    assert.deepEqual([...fake.vms.keys()], ["unrelated"]);
  });

  it("a VM already gone counts as released", async () => {
    const fake = fakeCove();
    const factory = coveVms({ client: fake.client, files: noFiles });
    await factory.createSandbox({ id: "g" });
    fake.vms.clear();
    await factory.release("g");
  });
});

describe("cove(): the pure adapter", () => {
  it("adapts an existing VM and never creates or deletes", async () => {
    const fake = fakeCove();
    fake.vms.set("existing", { name: "existing", state: "running", tags: {} });
    const factory = cove(fake.client, "existing", { cwd: "/work", files: noFiles });
    const sandbox = await factory.createSandbox({ id: "anything" });
    assert.equal(sandbox.cwd, "/work");
    await sandbox.exec("true");
    assert.equal(fake.creates.length, 0);
    assert.deepEqual(
      fake.log.filter((l) => l.startsWith("delete")),
      [],
    );
    assert.ok(fake.execs.every((e) => e.vm === "existing"));
  });

  it("passes sendsExecEnv through to the driver: env is refused without it, sent with it", async () => {
    const fake = fakeCove();
    fake.vms.set("v", { name: "v", state: "running", tags: {} });
    const without = await cove(fake.client, "v", { files: noFiles }).createSandbox({ id: "x" });
    await assert.rejects(without.exec("true", { env: { A: "1" } }), TypeError);
    const withIt = await cove(fake.client, "v", {
      files: noFiles,
      sendsExecEnv: true,
    }).createSandbox({ id: "x" });
    await withIt.exec("true", { env: { A: "1" } });
  });

  it("defaults the cwd to /workspace", async () => {
    const fake = fakeCove();
    const sandbox = await cove(fake.client, "v", { files: noFiles }).createSandbox({ id: "x" });
    assert.equal(sandbox.cwd, "/workspace");
  });

  it("accepts client options instead of a client", () => {
    assert.doesNotThrow(() => cove({ baseUrl: "https://cove.example.com", token: "cvk_x" }, "v"));
  });
});

describe("errors from another @runcove/sdk copy (classified by shape)", () => {
  /** An API error that is not an instance of this package's SDK classes. */
  const foreign = (status: number, code: string) =>
    Object.assign(new Error(`HTTP ${status}: ${code}`), { name: "ConflictError", status, code });

  it("a foreign 409 invalid_state_transition while reviving still waits for the VM", async () => {
    const fake = fakeCove();
    fake.vms.set("old", { name: "old", state: "stopped", tags: { "flue-id": "f" } });
    let starts = 0;
    fake.client.vms.start = async (name) => {
      starts++;
      const vm = fake.vms.get(name);
      if (vm) setTimeout(() => (vm.state = "running"), 5);
      throw foreign(409, "invalid_state_transition");
    };
    await coveVms({ client: fake.client, files: noFiles }).createSandbox({ id: "f" });
    assert.equal(starts, 1);
    assert.equal(fake.creates.length, 0);
  });

  it("a foreign 404 on delete counts as already gone", async () => {
    const fake = fakeCove();
    const factory = coveVms({ client: fake.client, files: noFiles });
    await factory.createSandbox({ id: "g" });
    const realDelete = fake.client.vms.delete;
    fake.client.vms.delete = async (name, ...rest) => {
      await realDelete(name, ...rest);
      throw foreign(404, "vm_not_found");
    };
    await factory.release("g");
  });
});
