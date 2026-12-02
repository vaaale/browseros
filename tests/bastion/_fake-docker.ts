// An in-memory stand-in for the Docker daemon, installed through docker.ts's
// `_setDockerForTests`. It models just what the Bastion's container and
// network calls touch — networks with their members, containers with their
// env, state and attachments — so a test can assert what the Bastion did to
// the daemon (which network a container landed on, who was connected where)
// without ever touching a real one. Calls are also recorded in order.
import os from "node:os";
import type Dockerode from "dockerode";
import { _setDockerForTests } from "../../bastion/src/docker";

export interface FakeContainer {
  Id: string;
  Name: string;
  Env: string[];
  running: boolean;
  /** network name → network id the endpoint was attached with */
  networks: Record<string, string>;
  createOpts?: Dockerode.ContainerCreateOptions;
  /** Bind mounts, as inspect reports them. */
  mounts?: { Source: string; Destination: string }[];
  /** Named volumes the container mounts — running or not, it holds them. */
  volumes: string[];
}

export interface FakeNetwork {
  Id: string;
  Name: string;
  opts: Dockerode.NetworkCreateOptions;
}

/** What the daemon answers when asked to remove a volume a container — any
 *  container, stopped ones included — still mounts. */
function volumeInUse(name: string, holders: string[]): Error {
  return Object.assign(
    new Error(`(HTTP code 409) unexpected - remove ${name}: volume is in use - [${holders.join(", ")}]`),
    { statusCode: 409 },
  );
}

function notFound(what: string): Error {
  return Object.assign(new Error(`(HTTP code 404) no such ${what}`), { statusCode: 404 });
}

/** What the daemon answers when it fails — not an "absent" answer. */
function serverError(call: string): Error {
  return Object.assign(new Error(`(HTTP code 500) server error - simulated failure of ${call}`), { statusCode: 500 });
}

let seq = 0;
const nextId = (prefix: string): string => `${prefix}${(++seq).toString(16).padStart(12, "0")}`;

export class FakeDocker {
  networks = new Map<string, FakeNetwork>();
  containers = new Map<string, FakeContainer>();
  calls: string[] = [];
  /** Make the next `disconnect` from this network name fail. */
  failDisconnectFrom = new Set<string>();
  /** Calls the daemon answers with a 500, as `"<op> <id or name>"`:
   *  `inspect`, `stop`, `remove` (containers), `inspectVolume`, `removeVolume`. */
  failing = new Set<string>();
  /** Named volumes that exist. */
  volumes = new Set<string>();
  /** The Bastion's own container — `os.hostname()` inside a container is its id. */
  readonly bastionId = os.hostname();

  constructor() {
    this.addNetwork("bos-net");
    this.containers.set(this.bastionId, {
      Id: this.bastionId,
      Name: "/bastion",
      Env: [],
      running: true,
      networks: { "bos-net": this.networks.get("bos-net")!.Id },
      volumes: [],
    });
  }

  addNetwork(name: string, opts: Partial<Dockerode.NetworkCreateOptions> = {}): FakeNetwork {
    const net = { Id: nextId("net"), Name: name, opts: { Name: name, ...opts } };
    this.networks.set(name, net);
    return net;
  }

  /** An existing container. By default a user container as an older Bastion
   *  left it (BOS_BASTION=1, no proof); pass `env` for anything else. */
  addContainer(name: string, opts: { running: boolean; networks: string[]; env?: string[]; volumes?: string[] }): FakeContainer {
    const c: FakeContainer = {
      Id: nextId("ctr"),
      Name: `/${name}`,
      Env: opts.env ?? ["BOS_BASTION=1", "BOS_DATA_DIR=/app/data"],
      running: opts.running,
      networks: Object.fromEntries(opts.networks.map((n) => [n, this.networks.get(n)?.Id ?? "gone"])),
      volumes: opts.volumes ?? [],
    };
    this.containers.set(c.Id, c);
    return c;
  }

  byName(name: string): FakeContainer | undefined {
    for (const c of this.containers.values()) if (c.Name === `/${name}`) return c;
    return undefined;
  }

  private find(idOrName: string): FakeContainer | undefined {
    return this.containers.get(idOrName) ?? this.byName(idOrName);
  }

  /** Every container attached to `network`. */
  members(network: string): string[] {
    return [...this.containers.values()].filter((c) => network in c.networks).map((c) => c.Name.slice(1));
  }

  // ── the Dockerode surface ─────────────────────────────────────────────────

  getNetwork(name: string) {
    return {
      inspect: async () => {
        const net = this.networks.get(name);
        if (!net) throw notFound(`network ${name}`);
        return { Id: net.Id, Name: net.Name };
      },
      connect: async ({ Container }: { Container: string }) => {
        this.calls.push(`connect ${Container} ${name}`);
        const net = this.networks.get(name);
        const c = this.find(Container);
        if (!net) throw notFound(`network ${name}`);
        if (!c) throw notFound(`container ${Container}`);
        c.networks[name] = net.Id;
      },
      remove: async () => {
        this.calls.push(`removeNetwork ${name}`);
        if (!this.networks.has(name)) throw notFound(`network ${name}`);
        if (this.members(name).length) throw new Error(`network ${name} has active endpoints`);
        this.networks.delete(name);
      },
      disconnect: async ({ Container }: { Container: string; Force?: boolean }) => {
        this.calls.push(`disconnect ${Container} ${name}`);
        if (this.failDisconnectFrom.has(name)) throw new Error(`simulated: cannot disconnect from ${name}`);
        const c = this.find(Container);
        if (!c) throw notFound(`container ${Container}`);
        delete c.networks[name];
      },
    };
  }

  async createNetwork(opts: Dockerode.NetworkCreateOptions) {
    this.calls.push(`createNetwork ${opts.Name}`);
    if (this.networks.has(opts.Name)) throw new Error(`network ${opts.Name} already exists`);
    this.addNetwork(opts.Name, opts);
    return this.getNetwork(opts.Name);
  }

  private failIf(call: string): void {
    if (this.failing.has(call)) throw serverError(call);
  }

  getContainer(idOrName: string) {
    return {
      inspect: async () => {
        this.failIf(`inspect ${idOrName}`);
        const c = this.find(idOrName);
        if (!c) throw notFound(`container ${idOrName}`);
        return {
          Id: c.Id,
          Name: c.Name,
          Config: { Env: c.Env },
          Mounts: c.mounts ?? [],
          State: { Running: c.running, Restarting: false, Status: c.running ? "running" : "exited", ExitCode: 0 },
          NetworkSettings: {
            Networks: Object.fromEntries(Object.entries(c.networks).map(([n, id]) => [n, { NetworkID: id }])),
          },
        };
      },
      start: async () => {
        this.calls.push(`start ${idOrName}`);
        const c = this.find(idOrName);
        if (!c) throw notFound(`container ${idOrName}`);
        for (const [n, id] of Object.entries(c.networks)) {
          if (this.networks.get(n)?.Id !== id) throw new Error(`network ${id} not found`);
        }
        c.running = true;
      },
      stop: async () => {
        this.calls.push(`stop ${idOrName}`);
        this.failIf(`stop ${idOrName}`);
        const c = this.find(idOrName);
        if (!c) throw notFound(`container ${idOrName}`);
        // As the daemon does: stopping a stopped container is a 304.
        if (!c.running) throw Object.assign(new Error("(HTTP code 304) container already stopped"), { statusCode: 304 });
        c.running = false;
      },
      remove: async () => {
        this.calls.push(`remove ${idOrName}`);
        this.failIf(`remove ${idOrName}`);
        const c = this.find(idOrName);
        if (!c) throw notFound(`container ${idOrName}`);
        this.containers.delete(c.Id);
      },
    };
  }

  async createContainer(opts: Dockerode.ContainerCreateOptions) {
    this.calls.push(`createContainer ${opts.name}`);
    const mode = opts.HostConfig?.NetworkMode ?? "bridge";
    const net = this.networks.get(mode);
    if (!net) throw notFound(`network ${mode}`);
    const c: FakeContainer = {
      Id: nextId("ctr"),
      Name: `/${opts.name}`,
      Env: opts.Env ?? [],
      running: false,
      networks: { [mode]: net.Id },
      createOpts: opts,
      volumes: (opts.HostConfig?.Mounts ?? []).filter((m) => m.Type === "volume" && m.Source).map((m) => m.Source!),
    };
    this.containers.set(c.Id, c);
    return { id: c.Id };
  }

  getVolume(name: string) {
    return {
      inspect: async () => {
        this.failIf(`inspectVolume ${name}`);
        if (!this.volumes.has(name)) throw notFound(`volume ${name}`);
        return { Name: name };
      },
      remove: async () => {
        this.calls.push(`removeVolume ${name}`);
        this.failIf(`removeVolume ${name}`);
        if (!this.volumes.has(name)) throw notFound(`volume ${name}`);
        // As the daemon does: a volume any container mounts — stopped or not
        // — cannot be removed until that container is.
        const holders = [...this.containers.values()].filter((c) => c.volumes.includes(name)).map((c) => c.Id);
        if (holders.length) throw volumeInUse(name, holders);
        this.volumes.delete(name);
      },
    };
  }

  async createVolume({ Name }: { Name: string }) {
    this.calls.push(`createVolume ${Name}`);
    if (this.volumes.has(Name)) throw new Error(`volume ${Name} already exists`);
    this.volumes.add(Name);
    return { Name };
  }

  getImage() {
    return { inspect: async () => ({ Id: "sha256:image" }) };
  }

  async listContainers() {
    return [...this.containers.values()]
      .filter((c) => c.Id !== this.bastionId)
      .map((c) => ({ Id: c.Id, Names: [c.Name], State: c.running ? "running" : "exited" }));
  }

  /** Install as the Bastion's Docker client; returns the restore function. */
  install(): () => void {
    return _setDockerForTests(this as unknown as Dockerode);
  }
}
