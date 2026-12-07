import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import plugin from "../src/plugin.mjs";

const key = "netcatty-vault.json";
const credential = { kind: "secret", id: "synthetic-reference-only", key: "sync-credential:token" };

// GitHub HTTP and credential grants are simulated. All file trees, blobs,
// commit objects, and compare-and-swap reference updates use a real Git repo.
function gitHub(t) {
  const cwd = mkdtempSync(join(tmpdir(), "netcatty-plugin-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function git(args, input) {
    return execFileSync("git", ["-c", "user.name=Sync Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, input, stdio: ["pipe", "pipe", "pipe"] });
  }
  const text = (args, input) => git(args, input).toString().trim();
  git(["init", "--bare", "-b", "main"]);
  const blob = text(["hash-object", "-w", "--stdin"], "untouched\n");
  const root = text(["mktree"], "100644 blob " + blob + "\tREADME.md\n");
  const first = text(["commit-tree", root, "-m", "initial"]);
  git(["update-ref", "refs/heads/main", first]);
  const head = () => text(["rev-parse", "refs/heads/main"]);
  const list = sha => text(["ls-tree", "-l", sha]).split("\n").filter(Boolean).map(line => {
    const [, mode, type, sha, size, path] = /^(\d+) (\w+) ([a-f0-9]{40})\s+(-|\d+)\t(.+)$/.exec(line);
    return { mode, type, sha, path, ...(size === "-" ? {} : { size: Number(size) }) };
  });
  const reply = (status, data) => ({ url: "", status, headers: {}, body: {
    encoding: "base64", data: (Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data))).toString("base64")
  } });
  const server = { private: true, failNext: null, head, text };
  server.request = async req => {
    const base = "https://api.github.com/repos/demo/vault";
    assert.ok(req.url.startsWith(base));
    assert.equal(req.authorization.scheme, "Bearer");
    const path = req.url.slice(base.length);
    const method = req.method;
    if (server.failNext === path) { server.failNext = null; return reply(503, {}); }
    assert.ok(Buffer.byteLength(req.body?.data || "") < 128 * 1024);
    const body = req.body ? JSON.parse(req.body.data) : {};
    if (!path) return reply(200, { id: 123, private: server.private, full_name: "demo/vault", default_branch: "main" });
    if (path === "/branches/main") return reply(200, { name: "main", commit: { sha: head(),
      commit: { tree: { sha: text(["rev-parse", "HEAD^{tree}"]) } } } });
    if (path.startsWith("/git/trees/")) {
      const sha = path.split("/").pop();
      return reply(200, { sha, truncated: false, tree: list(sha) });
    }
    if (path.startsWith("/git/blobs/")) {
      assert.equal(req.headers.Accept, "application/vnd.github.raw+json");
      return reply(200, git(["cat-file", "blob", path.split("/").pop()]));
    }
    if (path === "/git/blobs" && method === "POST") {
      return reply(201, { sha: text(["hash-object", "-w", "--stdin"], Buffer.from(body.content, "base64")) });
    }
    if (path === "/git/trees" && method === "POST") {
      const entries = new Map((body.base_tree ? list(body.base_tree) : []).map(e => [e.path, e]));
      for (const e of body.tree) {
        if (e.sha === null) assert.ok(entries.delete(e.path)); else entries.set(e.path, e);
      }
      const input = [...entries.values()].map(e => e.mode + " " + e.type + " " + e.sha + "\t" + e.path + "\n").join("");
      return reply(201, { sha: text(["mktree"], input) });
    }
    if (path === "/git/commits" && method === "POST") {
      return reply(201, { sha: text(["commit-tree", body.tree, "-p", body.parents[0], "-m", body.message]) });
    }
    if (path === "/git/refs/heads/main" && method === "PATCH") {
      assert.equal(body.force, false);
      if (head() === body.sha) return reply(200, {});
      const parent = text(["rev-parse", body.sha + "^"]);
      if (head() !== parent) return reply(422, {});
      git(["update-ref", "refs/heads/main", body.sha, parent]);
      return reply(200, {});
    }
    return reply(404, {});
  };
  return server;
}
function device(server) {
  let handler, restore;
  const choose = { index: 0, confirm: true, beforeConfirm: null, items: [] };
  const leases = new Set();
  const context = {
    subscriptions: { add() {} },
    providers: { register(id, kind, value) { assert.equal(kind, "sync"); handler = value; } },
    commands: { registerCommand(id, fn) { restore = fn; } },
    credentials: { async createLease(ref, { operationId }) {
      assert.deepEqual(ref, credential); assert.equal(operationId, "network:https://api.github.com");
      const lease = { kind: "secret-lease", id: randomBytes(16).toString("hex"), operationId, expiresAt: Date.now() + 30000 };
      leases.add(lease.id); return lease;
    } },
    network: { async request(req) {
      assert.ok(leases.delete(req.credentialLease.id)); return server.request(req);
    } },
    ui: { async quickPick(title, items) { choose.items = items; return items[choose.index]?.id; },
      async confirm() { await choose.beforeConfirm?.(); return choose.confirm; } }
  };
  plugin.activate(context);
  const connect = (extra = {}) => handler.connect({ payload: { configuration: { repository: "demo/vault", ...extra }, credential } });
  const write = (value, expectedRevision) => handler.writeObject({ payload: { key, expectedRevision,
    byteLength: Buffer.byteLength(value), encoding: "base64", data: Buffer.from(value).toString("base64") } });
  const read = () => handler.readObject({ payload: { key } });
  const value = async () => Buffer.from((await read()).data, "base64").toString();
  return { handler, restore, choose, connect, write, read, value, context };
}
test("two devices rotate three previous versions, cancel and restore", async t => {
  const server = gitHub(t), a = device(server), b = device(server);
  await a.connect(); await b.connect();
  assert.deepEqual(await b.read(), { found: false });
  for (const v of ["one", "two", "three", "four", "five"]) await a.write(v);
  assert.equal(await b.value(), "five");
  const prior = server.head(); b.choose.confirm = false; await b.restore();
  assert.equal(b.choose.items.length, 3); assert.equal(server.head(), prior);
  b.choose.index = 2; b.choose.confirm = true; await b.restore();
  assert.equal(await a.value(), "two");
  assert.equal(server.text(["show", "HEAD:README.md"]), "untouched");
  b.choose.index = 0; await b.restore(); assert.equal(await a.value(), "five");
});
test("configurable retention, exact-byte retry and disconnect", async t => {
  const server = gitHub(t), a = device(server);
  await assert.rejects(a.connect({ historyLimit: 31 }), /0 至 30/);
  await a.connect({ historyLimit: 1 });
  await a.write("A"); await a.write("B"); await a.write("C");
  const b = device(server); await b.connect(); await b.write("D");
  b.choose.confirm = false; await b.restore(); assert.equal(b.choose.items.length, 1);
  await a.write("C");
  const before = server.head(); await a.write("C"); assert.equal(server.head(), before);
  a.choose.confirm = false; await a.restore(); assert.equal(a.choose.items.length, 1);
  await a.connect({ historyLimit: 0 }); await a.write("C");
  await assert.rejects(a.restore(), /没有可恢复/);
  a.handler.disconnect(); assert.equal(a.handler.getAccount().account, null);
  await assert.rejects(a.read(), /先在云同步/);
  await a.connect(); assert.equal(await a.value(), "C");
});
test("stale writes, concurrent updates, delete and restore are conditional", async t => {
  const server = gitHub(t), a = device(server), b = device(server);
  await a.connect(); await b.connect();
  const base = (await a.write("base", null)).revision;
  await assert.rejects(b.write("late", null), { code: "failed_precondition" });
  const races = await Promise.allSettled([a.write("a", base), b.write("b", base)]);
  assert.equal(races.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(races.find(r => r.status === "rejected").reason.code, "failed_precondition");
  a.choose.beforeConfirm = () => b.write("during picker");
  await assert.rejects(a.restore(), { code: "failed_precondition" });
  assert.equal(await b.value(), "during picker");
  await assert.rejects(a.handler.deleteObject({ payload: { key, expectedRevision: base } }), /revision mismatch/);
  const current = (await b.read()).revision;
  assert.deepEqual(await b.handler.deleteObject({ payload: { key, expectedRevision: current } }), { deleted: true });
  assert.deepEqual(await a.read(), { found: false });
  assert.equal(server.text(["show", "HEAD:README.md"]), "untouched");
});
test("binary stream round trip, short input, failed commit and retry", async t => {
  const server = gitHub(t), a = device(server), b = device(server);
  await a.connect(); await b.connect(); await a.write("original");
  const bytes = randomBytes(260000);
  function streamWrite(short) {
    const chunks = [bytes.subarray(0, 89001), bytes.subarray(89001, short ? -1 : undefined)];
    return a.handler.writeObject({ payload: { key, byteLength: bytes.length }, input: Promise.resolve({ read: async () => chunks.shift() ?? null }) });
  }
  await assert.rejects(streamWrite(true), /不完整/);
  server.failNext = "/git/refs/heads/main"; await assert.rejects(streamWrite(false), /503/);
  assert.equal(await b.value(), "original");
  await streamWrite(false);
  const packets = []; let ended = false;
  const result = await b.handler.readObject({ payload: { key }, output: {
    async write(data) { packets.push(data); }, async end() { ended = true; }
  } });
  assert.ok(ended); assert.equal(result.streamed, true); assert.deepEqual(Buffer.concat(packets), bytes);
  await assert.rejects(a.handler.writeObject({ payload: { key, byteLength: 2097153 } }), /2 MiB/);
});
test("reject public repositories, wrong credentials and an inaccessible branch", async t => {
  const server = gitHub(t), a = device(server);
  server.private = false; await assert.rejects(a.connect(), /私有仓库/);
  server.private = true; await assert.rejects(a.connect({ branch: "absent" }), /404/);
  await assert.rejects(a.handler.connect({ payload: { configuration: { repository: "demo/vault" } } }), /token/);
  await a.connect(); const head = server.head();
  server.private = false; await assert.rejects(a.write("private only"), /私有仓库/);
  assert.equal(server.head(), head);
});

test("Netcatty RPC activates the package and preserves sync results and conflict codes", async t => {
  const upstream = resolve("vendor/netcatty");
  const require = createRequire(import.meta.url);
  const { PluginRpcRouter } = require(join(upstream, "electron/plugins/rpcRouter.cjs"));
  const { startPluginRuntime } = await import(pathToFileURL(join(upstream, "electron/plugins/runtime/runtimePeer.mjs")));
  const server = gitHub(t), { context } = device(server);
  const id = "io.github.netcatty-private-sync";
  const features = ["network.credential-lease", "host.interactions", "commands.interactive"];
  const { port1, port2 } = new MessageChannel();
  const host = new PluginRpcRouter({ pluginId: id, send: message => port1.postMessage(message),
    handlers: {
      "network.request": req => context.network.request(req),
      "credentials.createLease": req => context.credentials.createLease(req.secret, req)
    } });
  port1.on("message", message => { void host.accept(message); });
  const versions = { netcattyVersion: "0.0.0", apiVersion: "0.1.0-internal.1" };
  const peer = await startPluginRuntime({ port: port2, loadPlugin: async () => ({ default: plugin }),
    config: { ...versions, pluginId: id, pluginVersion: "1.0.0", enabledFeatures: features } });
  t.after(async () => { await peer.dispose(); host.close(); port1.close(); port2.close(); });
  await host.request("plugin.initialize", { ...versions, supportedFeatures: features });
  await host.request("plugin.activate", {});
  const invoke = (operation, payload) => host.request("provider.invoke", { providerId: id + ".storage",
    kind: "sync", operation, payload, requestId: "test-" + operation, deadlineMs: 10000 });
  const connection = await invoke("connect", { configuration: { repository: "demo/vault" }, credential, operationId: "connect" });
  assert.equal(connection.status, "ok", JSON.stringify(connection));
  const payload = { key, byteLength: 3, data: "YWJj", encoding: "base64", expectedRevision: null, operationId: "write" };
  assert.equal((await invoke("writeObject", payload)).result.created, true);
  assert.equal((await invoke("readObject", { key, operationId: "read" })).result.data, payload.data);
  const stale = await invoke("writeObject", payload);
  assert.equal(stale.status, "failed");
  assert.equal(stale.error.code, -32009);
});
