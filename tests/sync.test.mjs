import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

const gistId = "1".repeat(32);
// Only the GitHub HTTP service is simulated. Push requests (including the
// expected old reference, compressed pack and checksum) are processed by Git.
function gitHub(t) {
  const cwd = mkdtempSync(join(tmpdir(), "netcatty-gist-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function git(args, input) {
    return execFileSync("git", ["-c", "user.name=Sync Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, input, stdio: ["pipe", "pipe", "pipe"] });
  }
  const text = (args, input) => git(args, input).toString().trim();
  git(["init", "--bare", "-b", "main"]);
  const blob = text(["hash-object", "-w", "--stdin"], "untouched\n");
  const root = text(["mktree"], "100644 blob " + blob + "\tnetcatty-init.txt\n");
  const first = text(["commit-tree", root, "-m", "initial"]);
  git(["update-ref", "refs/heads/main", first]);
  const head = () => text(["rev-parse", "HEAD"]);
  const reply = (status, data) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    assert.ok(bytes.length <= 128 * 1024, "response exceeds host broker limit");
    return { status, headers: {}, body: { encoding: "base64", data: bytes.toString("base64") } };
  };
  const server = { private: true, owner: 1, failPublish: false, head, text, pushes: 0 };
  server.request = async req => {
    const url = new URL(req.url);
    if (url.origin === "https://api.github.com") {
      assert.equal(req.authorization.scheme, "Bearer");
      if (url.pathname === "/user") return reply(200, { id: 1, login: "demo" });
      const [,, id, rev] = url.pathname.split("/");
      assert.equal(id, gistId); assert.match(rev, /^[0-9a-f]{40}$/);
      const files = {};
      for (const filename of text(["ls-tree", "--name-only", rev]).split("\n")) {
        const bytes = git(["show", rev + ":" + filename]);
        files[filename] = { filename, size: bytes.length, content: bytes.toString(), truncated: false };
      }
      return reply(200, { id, owner: { id: server.owner }, public: !server.private, files, truncated: false });
    }
    assert.equal(url.origin, "https://gist.github.com");
    assert.deepEqual(req.authorization, { scheme: "Basic", username: "demo" });
    if (req.method === "GET") {
      assert.equal(url.pathname + url.search, "/" + gistId + ".git/info/refs?service=git-receive-pack");
      return reply(200, Buffer.concat([Buffer.from("001f# service=git-receive-pack\n0000"),
        git(["receive-pack", "--stateless-rpc", "--advertise-refs", "."])]));
    }
    assert.equal(url.pathname, "/" + gistId + ".git/git-receive-pack");
    const pack = Buffer.from(req.body.data, "base64");
    assert.ok(pack.length <= 128 * 1024, "request exceeds host broker limit");
    server.pushes++;
    if (server.failPublish && server.pushes === server.failPublish) {
      server.failPublish = false; return reply(503, {});
    }
    return reply(200, git(["receive-pack", "--stateless-rpc", "."], pack));
  };
  return server;
}
function device(server, storage = new Map(), settings = new Map()) {
  let handler;
  const commands = new Map();
  const choose = { index: 0, confirm: true, beforeConfirm: null, items: [] };
  const leases = new Set();
  const context = {
    subscriptions: { add() {} },
    providers: { register(id, kind, value) { assert.equal(kind, "sync"); handler = value; } },
    commands: { registerCommand(id, fn) { commands.set(id.split(".").at(-1), fn); } },
    storage, settings,
    credentials: { async createLease(ref, { operationId }) {
      assert.deepEqual(ref, settings.get("io.github.netcatty-gist-sync.token") ?? credential);
      assert.ok(["network:https://api.github.com", "network:https://gist.github.com"].includes(operationId));
      const lease = { kind: "secret-lease", id: randomBytes(16).toString("hex"), operationId, expiresAt: Date.now() + 30000 };
      leases.add(lease.id); return lease;
    } },
    network: { async request(req) {
      assert.ok(leases.delete(req.credentialLease.id)); assert.equal(req.credentialLease.operationId, "network:" + new URL(req.url).origin); return server.request(req);
    } },
    ui: { async quickPick(title, items) { choose.items = items; return items[choose.index]?.id; },
      async confirm() { await choose.beforeConfirm?.(); return choose.confirm; } }
  };
  plugin.activate(context);
  const connect = (extra = {}) => handler.connect({ payload: { configuration: { gistId, ...extra }, credential } });
  const write = async (value, expectedRevision) => handler.writeObject({ payload: { key,
    expectedRevision: expectedRevision === undefined ? (await read()).revision ?? null : expectedRevision,
    byteLength: Buffer.byteLength(value), encoding: "base64", data: Buffer.from(value).toString("base64") } });
  const read = () => handler.readObject({ payload: { key } });
  const value = async () => Buffer.from((await read()).data, "base64").toString();
  return { handler, restore: commands.get("restore"), review: commands.get("review"), choose, connect, write, read, value, context };
}
test("two devices rotate three previous versions, cancel and restore", async t => {
  const server = gitHub(t), a = device(server), b = device(server);
  await a.connect(); await b.connect();
  assert.deepEqual(await b.read(), { found: false });
  for (const v of ["one", "two", "three", "four", "five"]) await a.write(v);
  await b.review();
  assert.equal(await b.value(), "five");
  const prior = server.head(); b.choose.confirm = false; await b.restore();
  assert.equal(b.choose.items.length, 3); assert.equal(server.head(), prior);
  b.choose.index = 2; b.choose.confirm = true; await b.restore();
  await a.review();
  assert.equal(await a.value(), "two");
  assert.equal(server.text(["show", "HEAD:netcatty-init.txt"]), "untouched");
  b.choose.index = 0; await b.restore(); await a.review(); assert.equal(await a.value(), "five");
});
test("configurable retention, exact-byte retry and disconnect", async t => {
  const server = gitHub(t), a = device(server);
  await assert.rejects(a.connect({ historyLimit: 31 }), /0 至 30/);
  await a.connect({ historyLimit: 1 });
  await a.write("A"); await a.write("B"); await a.write("C");
  const b = device(server); await b.connect(); await b.review(); await b.write("D");
  b.choose.confirm = false; await b.restore(); assert.equal(b.choose.items.length, 1);
  await a.review(); await a.write("C");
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
  await b.review();
  const races = await Promise.allSettled([a.write("a", base), b.write("b", base)]);
  assert.equal(races.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(races.find(r => r.status === "rejected").reason.code, "failed_precondition");
  await b.review();
  a.choose.beforeConfirm = () => b.write("during picker");
  await assert.rejects(a.restore(), { code: "failed_precondition" });
  assert.equal(await b.value(), "during picker");
  await assert.rejects(a.handler.deleteObject({ payload: { key, expectedRevision: base } }), /revision mismatch/);
  const current = (await b.read()).revision;
  assert.deepEqual(await b.handler.deleteObject({ payload: { key, expectedRevision: current } }), { deleted: true });
  a.choose.beforeConfirm = null; await a.review();
  assert.deepEqual(await a.read(), { found: false });
  assert.equal(server.text(["show", "HEAD:netcatty-init.txt"]), "untouched");
});
test("binary stream round trip, short input, failed commit and retry", async t => {
  const server = gitHub(t), a = device(server), b = device(server);
  await a.connect(); await b.connect(); const original = await a.write("original"); await b.review();
  const bytes = randomBytes(260000);
  function streamWrite(short) {
    const chunks = [bytes.subarray(0, 89001), bytes.subarray(89001, short ? -1 : undefined)];
    return a.handler.writeObject({ payload: { key, byteLength: bytes.length, expectedRevision: original.revision }, input: Promise.resolve({ read: async () => chunks.shift() ?? null }) });
  }
  await assert.rejects(streamWrite(true), /不完整/);
  server.failPublish = server.pushes + 3;
  const before = server.pushes; await assert.rejects(streamWrite(false), /503/);
  assert.equal(await b.value(), "original");
  await streamWrite(false);
  // Two commits from the interrupted transfer were reused on retry.
  assert.equal(server.pushes - before, Math.ceil(bytes.length / (48 * 1024)) + 2);
  await b.review();
  const packets = []; let ended = false;
  const result = await b.handler.readObject({ payload: { key }, output: {
    async write(data) { packets.push(data); }, async end() { ended = true; }
  } });
  assert.ok(ended); assert.equal(result.streamed, true); assert.deepEqual(Buffer.concat(packets), bytes);
  await assert.rejects(a.handler.writeObject({ payload: { key, byteLength: 2097153 } }), /2 MiB/);
});
test("reject public Gists, wrong owner, wrong credentials and invalid Gist IDs", async t => {
  const server = gitHub(t), a = device(server);
  server.private = false; await assert.rejects(a.connect(), /Secret Gist/);
  server.private = true; server.owner = 2; await assert.rejects(a.connect(), /Secret Gist/); server.owner = 1;
  await assert.rejects(a.connect({ gistId: "not-a-gist" }), /gistId/);
  await assert.rejects(a.handler.connect({ payload: { configuration: { gistId } } }), /token/);
  await a.connect(); const head = server.head();
  server.private = false; await assert.rejects(a.write("private only"), /Secret Gist/);
  assert.equal(server.head(), head);
});

test("settings form connects using an opaque password reference and empty provider configuration", async t => {
  const manifest = JSON.parse(readFileSync("src/netcatty.plugin.json", "utf8"));
  const { secretSettingKey } = createRequire(import.meta.url)("../vendor/netcatty/electron/plugins/contributionService.cjs");
  const [address, token, retention] = manifest.contributes.settings;
  assert.deepEqual([address.control, token.control, retention.control], ["text", "password", "number"]);
  assert.equal(token.secret, true);
  assert.equal(retention.default, 3);
  assert.ok(!manifest.contributes.providers[0].configurationSchema.required);
  const ref = { ...credential, key: secretSettingKey(token.id, token.scope, "application") };
  assert.ok(manifest.permissions.optional[0].resources.includes("secret:" + ref.key));
  const settings = new Map([[address.id, "https://gist.github.com/example/" + gistId], [retention.id, 0]]);
  const a = device(gitHub(t), new Map(), settings);
  const connect = () => a.handler.connect({ payload: { configuration: {} } });
  await assert.rejects(connect(), /插件设置中填写 GitHub 令牌/);
  settings.set(token.id, ref);
  await connect(); await a.write("first"); await a.write("next");
  await assert.rejects(a.restore(), /没有可恢复/);
});

test("sequential offline edits require review across reconnects and restarts", async t => {
  const server = gitHub(t), storage = new Map(), a = device(server);
  let b = device(server, storage);
  await a.connect(); await b.connect(); const base = await a.write("shared");
  await b.review(); assert.equal(await b.value(), "shared"); b.handler.disconnect();
  const newest = await a.write("A added a host", base.revision);
  b = device(server, storage); await b.connect();
  const prior = server.head();
  await assert.rejects(b.read(), /同步已暂停/);
  await assert.rejects(b.write("B edited offline", base.revision), /revision mismatch/);
  await assert.rejects(b.write("B edited offline", newest.revision), /同步已暂停/);
  b.choose.confirm = false; await b.review();
  await assert.rejects(b.read(), /同步已暂停/); assert.equal(server.head(), prior);
  b.choose.confirm = true;
  b.choose.beforeConfirm = () => a.write("A changed again");
  await assert.rejects(b.review(), /revision mismatch/);
  await assert.rejects(b.read(), /同步已暂停/);
  b.choose.beforeConfirm = null; await b.review();
  assert.equal(await b.value(), "A changed again");
  await assert.rejects(b.handler.writeObject({ payload: { key, data: "YQ==", byteLength: 1 } }), /已阻止覆盖/);
  await b.write("host merged A and B"); await a.review();
  assert.equal(await a.value(), "host merged A and B");
});

test("new or reinstalled device and a device returning after cloud deletion cannot overwrite silently", async t => {
  const server = gitHub(t), a = device(server);
  await a.connect(); const initial = await a.write("config A", null);
  const b = device(server); await b.connect();
  await assert.rejects(b.read(), /同步已暂停/);
  await assert.rejects(b.write("fresh installation", initial.revision), /同步已暂停/);
  await b.review(); assert.equal(await b.value(), "config A");
  await a.handler.deleteObject({ payload: { key, expectedRevision: initial.revision } });
  const afterDelete = server.head();
  await assert.rejects(b.read(), /空 Gist/);
  await assert.rejects(b.write("old local copy", null), /同步已暂停/);
  assert.equal(server.head(), afterDelete);
  await b.review(); assert.deepEqual(await b.read(), { found: false });
});

test("corrupt history cannot become current and failed or cancelled reads do not replace data", async t => {
  const server = gitHub(t), a = device(server);
  await a.connect(); await a.write("older"); await a.write("current");
  const stable = server.head(), request = server.request;
  server.request = async req => {
    const reply = await request(req);
    if (!req.url.includes("/gists/")) return reply;
    const gist = JSON.parse(Buffer.from(reply.body.data, "base64"));
    if (gist.files["netcatty-part.txt"]) {
      const part = gist.files["netcatty-part.txt"];
      const bytes = Buffer.from(part.content, "base64");
      bytes[0] ^= 1;
      part.content = bytes.toString("base64");
      reply.body.data = Buffer.from(JSON.stringify(gist)).toString("base64");
    }
    return reply;
  };
  await assert.rejects(a.restore(), /快照校验失败/);
  await assert.rejects(a.read(), /快照校验失败/);
  server.request = request;
  await assert.rejects(a.handler.readObject({ payload: { key }, cancellationToken: { isCancellationRequested: true } }),
    { code: "cancelled" });
  assert.equal(server.head(), stable);
  assert.equal(await a.value(), "current");
});

test("Netcatty RPC activates the package and preserves sync results and conflict codes", async t => {
  const upstream = resolve("vendor/netcatty");
  const require = createRequire(import.meta.url);
  const { PluginRpcRouter } = require(join(upstream, "electron/plugins/rpcRouter.cjs"));
  const { startPluginRuntime } = await import(pathToFileURL(join(upstream, "electron/plugins/runtime/runtimePeer.mjs")));
  const server = gitHub(t), { context } = device(server);
  const id = "io.github.netcatty-gist-sync";
  const features = ["network.credential-lease", "host.interactions", "commands.interactive"];
  const { port1, port2 } = new MessageChannel();
  const host = new PluginRpcRouter({ pluginId: id, send: message => port1.postMessage(message),
    handlers: {
      "settings.get": () => ({ found: false }),
      "storage.get": ({ key }) => context.storage.has(key) ? { found: true, value: context.storage.get(key) } : { found: false },
      "storage.set": ({ key, value }) => { context.storage.set(key, value); return null; },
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
  const connection = await invoke("connect", { configuration: { gistId }, credential, operationId: "connect" });
  assert.equal(connection.status, "ok", JSON.stringify(connection));
  const payload = { key, byteLength: 3, data: "YWJj", encoding: "base64", expectedRevision: null, operationId: "write" };
  assert.equal((await invoke("writeObject", payload)).result.created, true);
  assert.equal((await invoke("readObject", { key, operationId: "read" })).result.data, payload.data);
  const stale = await invoke("writeObject", payload);
  assert.equal(stale.status, "failed");
  assert.equal(stale.error.code, -32009);
});
