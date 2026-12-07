import { PluginError } from "@netcatty/plugin-sdk";
import { commitFiles, conflict, digest, from64, getRef, to64 } from "./gist-git.mjs";

const ID = "io.github.netcatty-gist-sync";
const KEY = "netcatty-vault.json";
const INIT = "netcatty-init.txt";
const INDEX = "netcatty-index.json";
const PART = "netcatty-part.txt";
const PROGRESS = "netcatty-transfer.json";
const MAX = 2 * 1024 * 1024;
const CHUNK = 48 * 1024;
const apiOrigin = "https://api.github.com";
const gitOrigin = "https://gist.github.com";
const sha = /^[0-9a-f]{40}$/;
const hash = /^[0-9a-f]{64}$/;
const fail = message => { throw new PluginError("invalid_argument", message); };
function key(payload) { if (payload.key !== KEY) fail("不支持的同步对象。"); }
function reserve(expected, current) { if (expected !== undefined && expected !== current) conflict(); }
function validLimit(n) { return Number.isInteger(n) && n >= 0 && n <= 30; }
async function connectionOptions(context, payload) {
  const address = await context.settings.get(ID + ".gistId");
  if (typeof address === "string" && address.trim()) {
    const credential = await context.settings.get(ID + ".token");
    if (credential?.kind !== "secret") fail("请在 GitHub Gist 同步的插件设置中填写 GitHub 令牌。");
    return { id: parseId(address), credential, limit: await context.settings.get(ID + ".historyLimit") };
  }
  if (!payload.configuration?.gistId) fail("请先打开「设置 → 插件 → GitHub Gist 同步」的设置齿轮，填写 Gist 地址和令牌。");
  if (payload.credential?.kind !== "secret" || payload.credential.key !== "sync-credential:token") {
    fail("请填写具有 gist 权限的 token。");
  }
  return { id: parseId(payload.configuration.gistId), credential: payload.credential, limit: payload.configuration.historyLimit };
}
function describeRevision(index) {
  return index.current ? new Date(index.current.at).toLocaleString() + " · " + index.revision.slice(0, 8) : "空 Gist";
}
function baselineKey(session) { return "reviewed." + session.owner + "." + session.id; }
async function checkBaseline(storage, session, index) {
  const previous = await storage.get(baselineKey(session));
  if ((previous ?? null) !== index.revision) {
    throw new PluginError("failed_precondition", "云端版本与本机记录不同（" + describeRevision(index) +
      "）。同步已暂停。请先选择同步策略，再在命令面板运行「GitHub Gist：查看并确认云端版本」。");
  }
}
function requireWriteRevision(expected, index) {
  reserve(expected, index.revision);
  if (expected === undefined && index.current) {
    throw new PluginError("failed_precondition", "请先读取最新云端版本再提交修改，已阻止覆盖。");
  }
}
function parseId(value) {
  const match = /^(?:https:\/\/gist\.github\.com\/[a-z0-9-]+\/)?([0-9a-f]{32})\/?$/i.exec(String(value ?? "").trim());
  if (!match) fail("gistId 请填写 Secret Gist 的 ID 或完整链接。");
  return match[1].toLowerCase();
}
function client(context, session, guard) {
  async function request(origin, path, headers, body) {
    guard();
    const credentialLease = await context.credentials.createLease(session.credential, {
      operationId: "network:" + origin, purpose: "Netcatty 加密 Gist 同步"
    });
    guard();
    const response = await context.network.request({ url: origin + path, headers, credentialLease,
      authorization: origin === apiOrigin ? { scheme: "Bearer" } : { scheme: "Basic", username: session.login },
      method: body ? "POST" : "GET", ...(body ? { body: { encoding: "base64", data: to64(body) } } : {}) });
    guard();
    if (response.status < 200 || response.status >= 300) {
      throw new PluginError("unavailable", "GitHub HTTP " + response.status + "。请检查 Gist ID、令牌的 gist 权限和 API 限流。");
    }
    return from64(response.body.data);
  }
  const json = async path => JSON.parse(new TextDecoder().decode(
    await request(apiOrigin, path, { Accept: "application/vnd.github+json", "Cache-Control": "no-cache" })));
  return {
    user: () => json("/user"),
    async gist(rev) {
      const gist = await json("/gists/" + session.id + "/" + rev);
      if (gist.id !== session.id || gist.public !== false || gist.owner?.id !== session.owner) {
        fail("请选择当前令牌所属账号创建的 Secret Gist。");
      }
      if (gist.truncated || !gist.files) fail("Gist 数据被截断。");
      return gist.files;
    },
    git: (path, body) => request(gitOrigin, "/" + session.id + ".git" + path,
      body ? { "Content-Type": "application/x-git-receive-pack-request", Accept: "application/x-git-receive-pack-result" }
        : { Accept: "application/x-git-receive-pack-advertisement", "Cache-Control": "no-cache" }, body)
  };
}
function fileText(files, name) {
  const f = files[name];
  if (f?.truncated || typeof f?.content !== "string" || f.encoding && f.encoding !== "utf-8") {
    fail("无法完整读取 Gist 文件 " + name);
  }
  return f.content;
}
function currentIndex(files) {
  if (!files[INDEX]) return { format: 1, revision: null, limit: 3, current: null, history: [] };
  const s = JSON.parse(fileText(files, INDEX));
  const c = s?.current;
  if (s?.format !== 1 || typeof s.revision !== "string" || !s.revision || !validLimit(s.limit) ||
      !c || !hash.test(c.hash) || !Number.isSafeInteger(c.at) || !Number.isInteger(c.size) || c.size < 0 || c.size > MAX ||
      !Array.isArray(c.parts) || c.parts.length !== Math.ceil(c.size / CHUNK) || c.parts.some(id => !sha.test(id)) ||
      !Array.isArray(s.history) || s.history.length > s.limit ||
      s.history.some(v => !v || !sha.test(v.rev) || !hash.test(v.hash) || !Number.isSafeInteger(v.at))) {
    fail("Gist 版本索引损坏。");
  }
  return s;
}
async function state(api) {
  const tip = await getRef(api.git);
  const files = await api.gist(tip.head);
  if (Object.keys(files).some(name => ![INIT, INDEX, PART, PROGRESS].includes(name)) ||
      !files[INIT] || files[INIT].size > 1024) {
    fail("请使用专用 Secret Gist，初始化文件名为 netcatty-init.txt，内容可填 Netcatty。");
  }
  const seed = fileText(files, INIT);
  return { tip, files, seed, index: currentIndex(files) };
}
async function inputBytes({ payload, input }) {
  const size = payload.byteLength;
  if (!Number.isInteger(size) || size < 0 || size > MAX) fail("加密数据超过 2 MiB 或长度无效。");
  if (!input) {
    const bytes = from64(payload.data);
    if (bytes.length !== size) fail("加密数据长度不匹配。");
    return bytes;
  }
  const bytes = new Uint8Array(size), stream = await input;
  let pos = 0;
  for (let part; (part = await stream.read()) !== null;) {
    if (pos + part.length > size) fail("输入流长度异常。");
    bytes.set(part, pos); pos += part.length;
  }
  if (pos !== size) fail("输入流不完整。");
  return bytes;
}
async function stage(api, s, bytes, checksum) {
  let tip = s.tip, parts = [];
  if (s.files[PROGRESS]) {
    const progress = JSON.parse(fileText(s.files, PROGRESS));
    if (progress.hash === checksum && Array.isArray(progress.before) &&
        progress.before.every(id => sha.test(id)) && progress.before.length < Math.ceil(bytes.length / CHUNK)) {
      parts = [...progress.before, tip.head];
    }
  }
  for (let pos = parts.length * CHUNK; pos < bytes.length; pos += CHUNK) {
    const files = { [INIT]: s.seed, [PART]: to64(bytes.subarray(pos, pos + CHUNK)),
      [PROGRESS]: JSON.stringify({ hash: checksum, before: parts }) };
    if (s.index.current) files[INDEX] = fileText(s.files, INDEX);
    tip = await commitFiles(api.git, tip, files, "Stage encrypted chunk");
    parts.push(tip.head);
  }
  return { tip, parts };
}
async function readSnapshot(api, c) {
  const bytes = new Uint8Array(c.size);
  for (let i = 0; i < c.parts.length; i += 3) {
    const chunks = await Promise.all(c.parts.slice(i, i + 3).map(async rev => from64(fileText(await api.gist(rev), PART))));
    chunks.forEach((chunk, j) => {
      const pos = (i + j) * CHUNK;
      if (chunk.length !== Math.min(CHUNK, bytes.length - pos)) fail("远端分块不完整。");
      bytes.set(chunk, pos);
    });
  }
  if (await digest(bytes) !== c.hash) fail("Gist 快照校验失败。");
  return bytes;
}
async function publish(api, s, tip, current, limit, message) {
  const old = s.index.current;
  const history = old ? [{ rev: s.tip.head, hash: old.hash, at: old.at }, ...s.index.history] : [];
  const revision = crypto.randomUUID();
  const index = { format: 1, current, revision, limit, history: history.filter(v => v.hash !== current.hash).slice(0, limit) };
  await commitFiles(api.git, tip, { [INIT]: s.seed, [INDEX]: JSON.stringify(index) }, message);
  return revision;
}

export default {
  activate(context) {
    let active = null, generation = 0;
    function operation(token) {
      const session = active;
      if (!session) fail("请先在云同步设置中连接 GitHub Gist。");
      return { session, api: client(context, session, () => {
        if (active !== session || token?.isCancellationRequested) throw new PluginError("cancelled", "同步已取消。");
      }) };
    }
    const handler = {
      async connect({ payload, cancellationToken }) {
        const ticket = ++generation;
        const { id, limit, credential } = await connectionOptions(context, payload);
        if (limit !== undefined && !validLimit(limit)) fail("historyLimit 须为 0 至 30 的整数。");
        const session = { id, credential, limit };
        const api = client(context, session, () => {
          if (generation !== ticket || cancellationToken?.isCancellationRequested) throw new PluginError("cancelled", "连接已取消。");
        });
        const user = await api.user();
        if (!Number.isSafeInteger(user.id) || !user.login) fail("无法识别 GitHub 账号。");
        session.owner = user.id; session.login = user.login;
        await state(api);
        session.account = { id: "gist:" + id, name: user.login + " · " + id };
        if (active?.id !== id || active.owner !== user.id || active.credential.id !== credential.id || active.limit !== limit) active = session;
        return { account: session.account };
      },
      disconnect() { generation++; active = null; return null; },
      getAccount() { return { account: active?.account ?? null }; },
      getCapabilities() { return { revisions: true, conditionalWrites: true, atomicReplacement: true, maxObjectBytes: MAX, maxObjects: 1 }; },
      async readObject({ payload, output, cancellationToken }) {
        key(payload);
        const { api, session } = operation(cancellationToken);
        const { index } = await state(api);
        await checkBaseline(context.storage, session, index);
        if (!index.current) return { found: false };
        const bytes = await readSnapshot(api, index.current);
        const result = { found: true, byteLength: bytes.length, revision: index.revision };
        if (bytes.length <= 90 * 1024) return { ...result, encoding: "base64", data: to64(bytes) };
        if (!output) fail("需要支持流传输的 Netcatty 版本。");
        for (let i = 0; i < bytes.length; i += CHUNK) await output.write(bytes.subarray(i, i + CHUNK));
        await output.end();
        return { ...result, streamed: true };
      },
      async writeObject(invocation) {
        key(invocation.payload);
        const { api, session } = operation(invocation.cancellationToken);
        const bytes = await inputBytes(invocation);
        const s = await state(api);
        requireWriteRevision(invocation.payload.expectedRevision, s.index);
        await checkBaseline(context.storage, session, s.index);
        const checksum = await digest(bytes), limit = session.limit ?? s.index.limit;
        let tip = s.tip, current = s.index.current;
        if (current?.hash === checksum) {
          if (limit === s.index.limit) return { created: false, revision: s.index.revision };
        } else {
          const staged = await stage(api, s, bytes, checksum);
          tip = staged.tip;
          current = { hash: checksum, at: Date.now(), size: bytes.length, parts: staged.parts };
        }
        const revision = await publish(api, s, tip, current, limit, "Publish encrypted Netcatty snapshot");
        await context.storage.set(baselineKey(session), revision);
        return { created: !s.index.current, revision };
      },
      async deleteObject({ payload, cancellationToken }) {
        key(payload);
        const { api, session } = operation(cancellationToken), s = await state(api);
        requireWriteRevision(payload.expectedRevision, s.index);
        await checkBaseline(context.storage, session, s.index);
        if (!s.index.current) return { deleted: false };
        await commitFiles(api.git, s.tip, { [INIT]: s.seed }, "Clear Netcatty snapshots");
        await context.storage.delete(baselineKey(session));
        return { deleted: true };
      }
    };
    context.subscriptions.add(context.providers.register(ID + ".storage", "sync", handler));
    context.subscriptions.add(context.commands.registerCommand(ID + ".review", async () => {
      const { session, api } = operation();
      const { index } = await state(api);
      const label = describeRevision(index);
      if (!await context.ui.confirm({
        title: "确认本机可以同步此云端版本？",
        message: session.account.name + "，云端版本：" + label +
          "。若两台设备都改过配置，请在云同步中选「智能合并（不传播删除）」。确认后手动或自动同步可继续使用当前同步策略。",
        confirmLabel: "允许同步此版本", cancelLabel: "暂缓同步"
      })) return;
      const latest = await state(api);
      if (latest.index.revision !== index.revision) conflict();
      await context.storage.set(baselineKey(session), index.revision);
      return { confirmed: true };
    }));
    context.subscriptions.add(context.commands.registerCommand(ID + ".restore", async () => {
      const { session, api } = operation(), s = await state(api);
      if (!s.index.history.length) fail("当前 Gist 还没有可恢复的历史版本。");
      const pick = await context.ui.quickPick("选择要恢复的 Gist 历史版本", s.index.history.map((v, i) => ({
        id: v.rev, label: "#" + (i + 1) + " · " + new Date(v.at).toLocaleString(), description: v.hash.slice(0, 12)
      })));
      const version = s.index.history.find(v => v.rev === pick);
      if (!version || !await context.ui.confirm({ title: "恢复 Gist 上的当前版本？",
        message: session.account.name + " 将切换到所选快照。恢复后请在云同步中选择优先云端。",
        confirmLabel: "恢复云端版本", cancelLabel: "取消" })) return;
      const old = currentIndex(await api.gist(version.rev)).current;
      if (!old || old.hash !== version.hash) fail("历史版本引用无效。");
      await readSnapshot(api, old);
      const revision = await publish(api, s, s.tip, { ...old, at: Date.now() }, session.limit ?? s.index.limit, "Restore Netcatty snapshot");
      await context.storage.set(baselineKey(session), revision);
      return { restored: true };
    }));
  }
};
