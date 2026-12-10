// Test-owned historical Surfpool fork, started from the launch plan `anchor
// test` prepared for
// this suite (ANCHOR_HISTORICAL_PLAN). The boundary is chosen here, in test
// code. Anchor compiled
// the fixtures; Surfpool applies them; SVM Replay executes historical state.
// The clock stays
// frozen until a test advances it explicitly.
"use strict";
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { join } = require("node:path");
const anchor = require("@anchor-lang/core");

const PLAN_SCHEMA = "anchor-historical-plan/v1";
const STARTUP_ERROR_SCHEMA = "surfpool-historical-startup-error/v1";
const OWN_KEY = "selecting Alchemy in Anchor.toml and setting API_ALCHEMY";

const SYSTEM_PROGRAM = "11111111111111111111111111111111";

class HistoricalForkError extends Error {
  constructor(code, message, details) {
    super(`${code}: ${message}`);
    this.code = code;
    this.details = details;
  }
}

function providerError(value) {
  const {code} = value;
  let message = value.message.replace(/\s+/g, " ").trim()
    .replace("with --provider alchemy --key env:API_ALCHEMY", `by ${OWN_KEY}`)
    .replace("with --historical-provider alchemy --key env:API_ALCHEMY", `by ${OWN_KEY}`);
  const retry = value.details?.retryAfterSeconds;
  if (Number.isSafeInteger(retry) && retry >= 0 && !message.includes(`${retry} second`)) {
    message = `${message.replace(/\.$/, "")}. Retry in ${retry} seconds.`;
  }
  const providers = value.details?.providerFailure?.providers;
  const txlab = Array.isArray(providers) && providers.some(provider => provider?.kind === "txlab-historical");
  if ((txlab || message.includes("TxLab")) && !message.includes(OWN_KEY)) {
    message = `${message.replace(/\.$/, "")}. Use your own Alchemy key by ${OWN_KEY}.`;
  }
  const failure = new HistoricalForkError(code, message, value.details);
  // A refused provider request is expected, not a bug in the test. Mocha and
  // Jest can render the error without reporting the helper's stack frames.
  failure.stack = failure.toString();
  return failure;
}

function plan() {
  const path = process.env.ANCHOR_HISTORICAL_PLAN;
  if (!path) {
    throw new HistoricalForkError("NO_PLAN", "run these tests with `anchor test` in a workspace with a [historical] section");
  }
  const value = JSON.parse(readFileSync(path, "utf8"));
  if (value.schema !== PLAN_SCHEMA) {
    throw new HistoricalForkError("PLAN_SCHEMA", `${path} is ${value.schema}, expected ${PLAN_SCHEMA}`);
  }
  return value;
}

async function freePorts(host) {
  const listeners = [];
  try {
    for (let i = 0; i < 3; i++) {
      const listener = createServer();
      await new Promise((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(0, host, resolve);
      });
      listeners.push(listener);
    }
    return listeners.map(listener => listener.address().port);
  } catch (error) {
    throw new HistoricalForkError("PORTS", `cannot allocate fork ports on ${host}: ${error.code ?? error.message}`);
  } finally {
    await Promise.all(listeners.map(listener => new Promise(resolve => listener.close(resolve))));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class HistoricalFork {
  /**
   * Starts a historical Surfpool fork after `after`, a transaction signature
   * or slot.
   * `dataDir` optionally selects Surfpool's historical cache directory.
   */
  static async start({ after, dataDir, startupTimeoutMs } = {}) {
    if (typeof after !== "string" || after.length === 0) {
      throw new HistoricalForkError("BOUNDARY", "choose `after` (a transaction signature or slot) in test code");
    }
    const launch = plan();
    const host = launch.surfpool.host;
    const surfnetId = `anchor-${process.pid}-${randomBytes(8).toString("hex")}`;
    const directory = join(launch.registry, "..", "forks-data", surfnetId);
    mkdirSync(join(directory, ".."), { recursive: true, mode: 0o700 });
    mkdirSync(directory, { mode: 0o700 });
    // A private image installed by this fork's launch arguments checks startup
    // readiness, not transport authentication for subsequent requests.
    const sentinel = {
      pubkey: anchor.web3.Keypair.generate().publicKey.toBase58(),
      lamports: 2_000_000 + randomBytes(2).readUInt16LE(0),
      data: randomBytes(16).toString("base64"),
    };
    const sentinelFile = join(directory, "sentinel.snapshot.json");
    writeFileSync(sentinelFile, `{"${sentinel.pubkey}":{"lamports":${sentinel.lamports},"owner":"${SYSTEM_PROGRAM}","executable":false,"rentEpoch":18446744073709551615,"data":"${sentinel.data}","parsedData":null}}\n`, { flag: "wx", mode: 0o600 });
    // Surfpool accepts separate ports. Do not require adjacent ephemeral ports.
    const [port, wsPort, studioPort] = await freePorts(host);
    const args = [...launch.surfpool.args, "--after", after, "--host", host, "--port", String(port),
      "--ws-port", String(wsPort), "--studio-port", String(studioPort), "--surfnet-id", surfnetId,
      "--snapshot", sentinelFile];
    if (dataDir) args.push("--historical-data-dir", dataDir);
    const logPath = join(directory, "surfpool.log");
    const log = openSync(logPath, "ax", 0o600);
    const child = spawn(launch.surfpool.program, args, {
      cwd: launch.surfpool.cwd,
      env: { ...process.env, SURFPOOL_HISTORICAL_ERROR_JSON: "1" },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    try {
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
    } catch (error) {
      throw new HistoricalForkError("SPAWN", `cannot start ${launch.surfpool.program}: ${error.code ?? error.message}`);
    }
    const record = join(launch.registry, `${surfnetId}.json`);
    try {
      writeFileSync(record, JSON.stringify({ pid: child.pid, surfnetId, port, studioPort, after }) + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      child.kill("SIGKILL");
      await exited;
      throw new HistoricalForkError("RECORD", `cannot record fork ${surfnetId} for cleanup: ${error.message}`);
    }
    const fork = new HistoricalFork({ launch, child, exited, record, directory, host, port, wsPort, surfnetId, after, logPath });
    try {
      await fork.#ready(sentinel, startupTimeoutMs ?? launch.startupWaitMs);
    } catch (error) {
      await fork.close();
      throw error;
    }
    return fork;
  }

  #launch; #child; #exited; #record; #logPath; #verified = false; #closed = false; #connections = [];
  #connectionFailures = [];
  #signer = anchor.web3.Keypair.generate();

  constructor({ launch, child, exited, record, directory, host, port, wsPort, surfnetId, after, logPath }) {
    this.#launch = launch;
    this.#child = child;
    this.#exited = exited;
    this.#record = record;
    this.#logPath = logPath;
    this.directory = directory;
    this.url = `http://${host}:${port}`;
    this.wsUrl = `ws://${host}:${wsPort}`;
    this.surfnetId = surfnetId;
    this.after = after;
    this.pid = child.pid;
    child.once("exit", () => {
      this.#verified = false;
      this.#connectionFailures.push(...this.#stopConnections());
    });
  }

  #assertRunning() {
    if (this.#closed) throw new HistoricalForkError("NOT_READY", "this fork is closed");
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) {
      throw new HistoricalForkError("EXITED", "this fork's surfpool child has exited");
    }
  }

  #assertReady() {
    this.#assertRunning();
    if (!this.#verified) throw new HistoricalForkError("NOT_READY", "this fork is not running");
  }

  async #call(method, params = []) {
    this.#assertRunning();
    const response = await fetch(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(30_000),
    });
    const value = await response.json();
    this.#assertRunning();
    if (value.error) throw new HistoricalForkError("RPC", `${method}: ${JSON.stringify(value.error)}`);
    return value.result;
  }

  /**
   * Read the owned child's structured startup failure, or fall back to older Surfpool logs.
   */
  #exitError(status) {
    let text = "";
    let unreadable = "";
    try { text = readFileSync(this.#logPath, "utf8"); } catch (error) { unreadable = `; its log is unreadable: ${error.message}`; }
    for (const line of text.split(/\r?\n/).reverse()) {
      if (!line.startsWith("{") || !line.includes(STARTUP_ERROR_SCHEMA)) continue;
      try {
        const value = JSON.parse(line);
        if (value.schema === STARTUP_ERROR_SCHEMA && typeof value.error?.code === "string"
            && typeof value.error?.message === "string") {
          return providerError(value.error);
        }
      } catch (error) {
        return new HistoricalForkError("PROTOCOL", `invalid Surfpool startup error: ${error.message}`);
      }
    }
    const typed = [...text.matchAll(/^Error: ([A-Z][A-Z0-9_]+): (.*)$/gm)].at(-1);
    if (typed) {
      if (typed[1].startsWith("SOURCE_") || typed[1] === "RESOURCE_LIMITED") {
        return providerError({code: typed[1], message: typed[2]});
      }
      return new HistoricalForkError(typed[1], `${typed[2]} (see ${this.#logPath})`);
    }
    return new HistoricalForkError("EXITED", `surfpool exited during startup (${JSON.stringify(status)}); see ${this.#logPath}${unreadable}`);
  }

  async #ready(sentinel, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let exit;
    this.#exited.then((status) => { exit = status; });
    let identified = false;
    let last = "no response";
    while (Date.now() < deadline) {
      if (exit) throw this.#exitError(exit);
      try {
        if (!identified) {
          const account = (await this.#call("getAccountInfo", [sentinel.pubkey, { encoding: "base64" }])).value;
          identified = account !== null && account.lamports === sentinel.lamports && account.owner === SYSTEM_PROGRAM
            && account.executable === false && account.data[0] === sentinel.data && account.data[1] === "base64";
          if (account !== null && !identified) throw new HistoricalForkError("IDENTITY", "the listener on this port is not this fork");
          last = identified ? "identified" : "sentinel not visible yet";
        }
        if (identified) {
          const info = (await this.#call("surfnet_getSurfnetInfo")).value;
          if (typeof info?.startup?.phase !== "string" || !Array.isArray(info.runbookExecutions)) {
            throw new HistoricalForkError("PROTOCOL", "surfnet_getSurfnetInfo reports no startup phase or runbooks; this Surfpool cannot prove the fork is ready");
          }
          if (info.startup.error) throw new HistoricalForkError("STARTUP", JSON.stringify(info.startup.error));
          const failed = info.runbookExecutions.filter((run) => run.errors?.length);
          if (failed.length) throw new HistoricalForkError("FIXTURES", JSON.stringify(failed));
          last = `startup ${info.startup.phase}, runbooks ${JSON.stringify(info.runbookExecutions.map((run) => run.completedAt))}`;
          if (info.startup.phase === "ready" && info.runbookExecutions.every((run) => run.completedAt != null) && !exit) {
            await this.#checkFixtures();
            this.#verified = true;
            await this.#checkRent();
            return;
          }
        }
      } catch (error) {
        if (error instanceof HistoricalForkError) throw error;
        last = String(error.cause?.code ?? error.message);
      }
      await sleep(100);
    }
    if (exit) throw this.#exitError(exit);
    throw new HistoricalForkError("STARTUP_TIMEOUT", `not ready within ${timeoutMs} ms (last: ${last}); raise [surfpool] startup_wait or see ${this.#logPath}`);
  }

  /**
   * Anchor funded generated mint/token images with its default rent;
   * the boundary decides.
   */
  async #checkRent() {
    for (const check of this.#launch.rentChecks) {
      const minimum = await this.#call("getMinimumBalanceForRentExemption", [check.dataLength]);
      if (check.lamports < minimum) {
        throw new HistoricalForkError("FIXTURE_RENT_MISMATCH", `${check.pubkey} has ${check.lamports} lamports; this boundary requires ${minimum}`);
      }
    }
  }

  async #checkFixtures() {
    const args = this.#launch.surfpool.args;
    // The plan starts with `start`, then Anchor's compiled snapshot if any.
    // Later snapshots belong to extra_args and may contain remote/null entries.
    if (args[1] !== "--snapshot") return;
    {
      const images = JSON.parse(readFileSync(args[2], "utf8"));
      for (const [pubkey, image] of Object.entries(images)) {
        const actual = (await this.#call("getAccountInfo", [pubkey, { encoding: "base64", commitment: "processed" }])).value;
        if (!actual || actual.lamports !== image.lamports || actual.owner !== image.owner
            || actual.executable !== image.executable || actual.data[0] !== image.data) {
          throw new HistoricalForkError("FIXTURE_MISMATCH", `${pubkey} differs from its declared image after startup`);
        }
      }
    }
  }

  /**
   * An RPC call to this verified fork, including explicit `surfnet_*` controls.
   */
  async rpc(method, params = []) {
    this.#assertReady();
    return this.#call(method, params);
  }

  /**
   * An Anchor provider for this fork; defaults to one disposable key per fork.
   * Fund it explicitly with setAccount. With a real funded key at a recent
   * boundary, leaked signed bytes may still be valid on mainnet.
   * A durable nonce can remain valid until its on-chain nonce advances.
   */
  provider(keypair, options = { commitment: "processed", preflightCommitment: "processed" }) {
    this.#assertReady();
    const signer = keypair ?? this.#signer;
    const connection = new anchor.web3.Connection(this.url, {
      commitment: options.commitment,
      wsEndpoint: this.wsUrl,
      fetch: async (input, init) => {
        this.#assertReady();
        const response = await fetch(input, init);
        this.#assertReady();
        return response;
      },
    });
    const socket = connection._rpcWebSocket;
    const connect = socket.connect.bind(socket);
    socket.connect = () => {
      try {
        this.#assertReady();
      } catch (error) {
        // web3 does not await its subscription updater: throwing here would
        // become an unhandled rejection instead of reaching the subscriber.
        if (!(error instanceof HistoricalForkError)) throw error;
        console.error(`historical fork ${this.surfnetId} WebSocket connection refused: ${error.message}`);
        return;
      }
      return connect();
    };
    this.#connections.push(connection);
    return new anchor.AnchorProvider(connection, new anchor.Wallet(signer), options);
  }

  /**
   * Defines an account in this fork only, e.g. a test account or wallet funding.
   */
  async setAccount(pubkey, { lamports = 0, owner = SYSTEM_PROGRAM, data = Buffer.alloc(0), executable = false } = {}) {
    return this.rpc("surfnet_setAccount", [pubkey.toString(), { lamports, owner: owner.toString(), data: Buffer.from(data).toString("hex"), executable, rentEpoch: 0 }]);
  }

  /**
   * Fast ELF setup through Surfpool's program-writing helper: installs an
   * upgradeable program at `programId` in this fork. This is not a loader
   * deployment; use a real deployment to test the loader. The program becomes
   * callable after the next explicit `advance()`.
   */
  async installProgram(programId, soPath, authority) {
    const elf = readFileSync(soPath);
    const id = new anchor.web3.PublicKey(programId.toString());
    const loader = new anchor.web3.PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
    const [programData] = anchor.web3.PublicKey.findProgramAddressSync([id.toBuffer()], loader);
    await this.setAccount(id);
    await this.setAccount(programData);
    const upgradeAuthority = (authority ?? this.#signer.publicKey).toString();
    for (let offset = 0; offset < elf.length; offset += 4096) {
      await this.rpc("surfnet_writeProgram", [id.toBase58(), elf.subarray(offset, offset + 4096).toString("hex"), offset, upgradeAuthority]);
    }
  }

  /** Explicit local slots; the historical clock never advances on its own. */
  async advance(slots = 1) {
    if (!Number.isSafeInteger(slots) || slots < 1) throw new HistoricalForkError("ADVANCE", "slots must be a positive integer");
    const slot = await this.rpc("getSlot", [{ commitment: "processed" }]);
    const target = slot + slots;
    if (!Number.isSafeInteger(slot) || !Number.isSafeInteger(target)) throw new HistoricalForkError("ADVANCE", `cannot advance slot ${slot} by ${slots}`);
    return this.rpc("surfnet_timeTravel", [{ absoluteSlot: target }]);
  }

  #stopConnections() {
    const failures = [];
    for (const connection of this.#connections) {
      const socket = connection._rpcWebSocket;
      try {
        socket?.setAutoReconnect?.(false);
        clearTimeout(socket?.reconnect_timer_id);
        // Older rpc-websockets cannot close before its first connection.
        // 1001 also avoids web3's explicit-1000 subscription reconnect path.
        if (socket?.socket) socket.close(1001);
      } catch (error) {
        failures.push(error);
      }
    }
    this.#connections = [];
    return failures;
  }

  /**
   * Stops this fork's own child; never signals or calls another listener.
   * Remove event and account listeners first: each `provider()` WebSocket is
   * closed here, and on child exit, with automatic reconnect disabled.
   */
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#connectionFailures.push(...this.#stopConnections());
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill("SIGTERM");
      let timer;
      const stopped = await Promise.race([
        this.#exited.then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), Math.max(this.#launch.shutdownWaitMs, 5_000)); }),
      ]);
      clearTimeout(timer); // no timer may outlive close()
      if (!stopped) {
        this.#child.kill("SIGKILL");
        await this.#exited;
      }
    }
    rmSync(this.#record, { force: true });
    if (this.#connectionFailures.length) throw new AggregateError(this.#connectionFailures, "fork stopped, but RPC connection cleanup failed");
  }
}

module.exports = { HistoricalFork, HistoricalForkError };
