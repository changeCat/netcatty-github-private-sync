import { PluginError } from "@netcatty/plugin-sdk";

const ID = "io.github.netcatty-private-sync";
const ORIGIN = "https://api.github.com";
const DIRECTORY = ".netcatty-sync-v1";
const OBJECT = "netcatty-vault.json";
const PART_BYTES = 72 * 1024; // One base64-encoded request fits the host's 128 KiB broker.
const MAX_BYTES = 2 * 1024 * 1024;
const INLINE_BYTES = 90 * 1024;
const MAX_HISTORY = 30;

function fail(message) { throw new PluginError("invalid_argument", message); }
function conflict() { throw new PluginError("failed_precondition", "revision mismatch：分支已更新，请重新下载并同步。"); }
function oid(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) fail("GitHub 返回了无效的 Git 对象 ID。");
  return value;
}
function checkKey(key) {
  if (key !== OBJECT) fail("不支持的 Netcatty 对象名称。");
}
function from64(value) {
  if (typeof value !== "string") fail("缺少 Base64 数据。");
  return Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
}
function to64(bytes) {
  let str = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    str += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(str);
}
function branchPath(name) {
  if (typeof name !== "string" || name.length > 200 || name.includes("..") ||
      !name.split("/").every(s => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(s) && !s.endsWith(".") && !s.endsWith(".lock"))) {
    fail("分支名仅支持字母、数字、下划线、连字符、点和斜杠。");
  }
  return name.split("/").map(encodeURIComponent).join("/");
}
function entry(path, type, sha) {
  return { path, type, mode: type === "tree" ? "040000" : "100644", sha };
}
function makeClient(context, repository, credential, guard) {
  return async function api(path, method = "GET", body, raw = false) {
    guard();
    const lease = await context.credentials.createLease(credential, {
      operationId: "network:" + ORIGIN, purpose: "GitHub 私有仓库同步"
    });
    guard();
    const response = await context.network.request({
      url: ORIGIN + "/repos/" + repository + path, method,
      headers: { Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
        ...(body ? { "Content-Type": "application/json" } : {}) },
      authorization: { scheme: "Bearer" }, credentialLease: lease,
      ...(body ? { body: { encoding: "utf8", data: JSON.stringify(body) } } : {})
    });
    guard();
    if (response.status < 200 || response.status >= 300) {
      const error = new PluginError("unavailable", "GitHub HTTP " + response.status + "。请检查仓库、分支、令牌权限或 API 限流。");
      error.status = response.status;
      throw error;
    }
    const bytes = from64(response.body.data);
    return raw ? bytes : JSON.parse(new TextDecoder().decode(bytes));
  };
}
async function privateRepo(api, repository) {
  const meta = await api("");
  if (meta.private !== true || meta.visibility && meta.visibility !== "private") fail("请选择 GitHub 私有仓库。");
  if (meta.full_name?.toLowerCase() !== repository) fail("仓库名称已变更，请更新连接配置。");
  return meta;
}
async function treeEntries(api, sha) {
  const result = await api("/git/trees/" + oid(sha));
  if (result.truncated !== false || !Array.isArray(result.tree) || result.sha !== sha) fail("Git 树不完整，已停止同步。");
  return result.tree;
}
async function headInfo(api, branch) {
  const result = await api("/branches/" + encodeURIComponent(branch));
  if (result.name !== branch) fail("分支名称已变更。");
  return { head: oid(result.commit.sha), root: oid(result.commit.commit.tree.sha) };
}
async function loadState(api, branch) {
  const base = await headInfo(api, branch);
  const folder = (await treeEntries(api, base.root)).find(e => e.path === DIRECTORY);
  if (!folder) return { ...base, versions: [], limit: 3 };
  if (folder.type !== "tree") fail("同步目录被其他文件占用。");
  const entries = await treeEntries(api, folder.sha);
  const slots = entries.map(e => {
    const match = /^(current|history-(\d{2}))-(\d{13})(?:-keep-(\d{2}))?$/.exec(e.path);
    if (!match || e.type !== "tree" || e.mode !== "040000") fail("同步目录格式异常，已停止写入。");
    const isCurrent = match[1] === "current";
    if (isCurrent !== Boolean(match[4]) || Number(match[4]) > MAX_HISTORY) fail("历史保留策略无效。");
    return { slot: isCurrent ? 0 : Number(match[2]), date: Number(match[3]), sha: oid(e.sha),
      limit: isCurrent ? Number(match[4]) : undefined, path: e.path };
  }).sort((a, b) => a.slot - b.slot);
  if (!slots[0]?.path.startsWith("current-") || slots.length > MAX_HISTORY + 1 ||
      slots.some((v, i) => v.slot !== i)) fail("历史版本索引损坏。");
  return { ...base, versions: slots, limit: slots[0].limit };
}
async function createTree(api, entries, base) {
  return oid((await api("/git/trees", "POST", { tree: entries, ...(base ? { base_tree: base } : {}) })).sha);
}
async function publish(api, session, state, versions, message) {
  // One new subtree publishes the current data and rotates the history together.
  const children = versions.map((v, i) => entry(
    i === 0 ? "current-" + v.date + "-keep-" + String(session.limit ?? state.limit).padStart(2, "0")
      : "history-" + String(i).padStart(2, "0") + "-" + v.date, "tree", v.sha));
  const folder = children.length ? await createTree(api, children) : null;
  const root = await createTree(api, [entry(DIRECTORY, "tree", folder)], state.root);
  const commit = oid((await api("/git/commits", "POST", { message, tree: root, parents: [state.head] })).sha);
  const metadata = await privateRepo(api, session.repository);
  if (metadata.id !== session.repoId) fail("目标仓库已更换，请重新连接。");
  try {
    await api("/git/refs/heads/" + branchPath(session.branch), "PATCH", { sha: commit, force: false });
  } catch (error) {
    if ([409, 422].includes(error.status) && (await headInfo(api, session.branch)).head !== state.head) conflict();
    throw error;
  }
  return commit;
}
function assertRevision(expected, state) {
  if (expected !== undefined && expected !== (state.versions.length ? state.head : null)) conflict();
}
async function inputBytes({ payload, input }) {
  const size = payload.byteLength;
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BYTES) fail("加密数据超过 2 MiB 或长度无效。");
  if (!input) {
    const data = from64(payload.data);
    if (data.length !== size) fail("加密数据长度不匹配。");
    return data;
  }
  const stream = await input;
  const bytes = new Uint8Array(size);
  let pos = 0;
  for (let part; (part = await stream.read()) !== null;) {
    if (pos + part.length > size) fail("输入流长度异常。");
    bytes.set(part, pos);
    pos += part.length;
  }
  if (pos !== size) fail("输入流不完整。");
  return bytes;
}
// Bounded batches keep broker frames small and avoid unbounded pending network calls.
async function mapParts(items, fn) {
  const result = [];
  for (let i = 0; i < items.length; i += 3) {
    result.push(...await Promise.all(items.slice(i, i + 3).map((v, j) => fn(v, i + j))));
  }
  return result;
}
function partName(index) { return "part-" + String(index).padStart(4, "0"); }
async function saveSnapshot(api, bytes) {
  const chunks = [];
  // A zero-length object also has a blob so its snapshot tree can be stored.
  for (let i = 0; i < Math.max(bytes.length, 1); i += PART_BYTES) chunks.push(bytes.subarray(i, i + PART_BYTES));
  const entries = await mapParts(chunks, async (chunk, index) => {
    const blob = await api("/git/blobs", "POST", { encoding: "base64", content: to64(chunk) });
    return entry(partName(index), "blob", oid(blob.sha));
  });
  return createTree(api, entries);
}
async function fetchSnapshot(api, version) {
  const entries = (await treeEntries(api, version.sha)).sort((a, b) => a.path.localeCompare(b.path));
  if (!entries.length || entries.length > Math.ceil(MAX_BYTES / PART_BYTES)) fail("分块数量无效。");
  let size = 0;
  entries.forEach((e, i) => {
    if (e.path !== partName(i) || e.type !== "blob" || e.mode !== "100644" ||
      !Number.isInteger(e.size) || e.size < 0 || e.size > PART_BYTES ||
      (i < entries.length - 1 && e.size !== PART_BYTES)) fail("分块索引无效。");
    size += e.size;
  });
  if (size > MAX_BYTES) fail("远端加密对象超过大小限制。");
  const parts = await mapParts(entries, async e => {
    const part = await api("/git/blobs/" + oid(e.sha), "GET", undefined, true);
    if (part.byteLength !== e.size) fail("远端分块不完整。");
    return part;
  });
  const data = new Uint8Array(size);
  let offset = 0;
  for (const bytes of parts) { data.set(bytes, offset); offset += bytes.length; }
  return data;
}
function rotate(versions, fresh, limit) {
  return [fresh, ...versions.filter(v => v.sha !== fresh.sha)].slice(0, limit + 1);
}
export default {
  activate(context) {
    let active = null;
    let generation = 0;
    function operation(token) {
      const session = active;
      if (!session) fail("请先在云同步设置中连接 GitHub 私有仓库。");
      const api = makeClient(context, session.repository, session.credential, () => {
        if (active !== session || token?.isCancellationRequested) fail("同步已取消或连接已切换。");
      });
      return { session, api };
    }
    const handler = {
      async connect({ payload, cancellationToken }) {
        const config = payload.configuration;
        const repository = String(config.repository || "").toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_-][a-z0-9_.-]{0,99}$/.test(repository)) fail("repository 请填写 owner/repo。");
        const limit = config.historyLimit;
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 0 || limit > MAX_HISTORY)) fail("historyLimit 须为 0 至 30 的整数。");
        const credential = payload.credential;
        if (credential?.kind !== "secret" || credential.key !== "sync-credential:token") fail("请在连接配置中填写 token。");
        const ticket = ++generation;
        const api = makeClient(context, repository, credential, () => {
          if (ticket !== generation || cancellationToken?.isCancellationRequested) fail("连接已取消。");
        });
        const meta = await privateRepo(api, repository);
        const branch = config.branch ?? meta.default_branch;
        branchPath(branch);
        await headInfo(api, branch);
        const account = { id: String(meta.id) + "/" + branch, name: repository + " · " + branch };
        if (!active || active.account.id !== account.id || active.repository !== repository ||
            active.credential.id !== credential.id || active.limit !== limit) {
          active = { repository, repoId: meta.id, branch, limit, credential, account };
        }
        return { account };
      },
      disconnect() { generation++; active = null; return null; },
      getAccount() { return { account: active?.account ?? null }; },
      getCapabilities() { return { revisions: true, conditionalWrites: true, atomicReplacement: true, maxObjectBytes: MAX_BYTES, maxObjects: 1 }; },
      async readObject({ payload, output, cancellationToken }) {
        checkKey(payload.key);
        const { session, api } = operation(cancellationToken);
        const state = await loadState(api, session.branch);
        if (!state.versions.length) return { found: false };
        const bytes = await fetchSnapshot(api, state.versions[0]);
        const result = { found: true, byteLength: bytes.length, revision: state.head };
        if (bytes.length <= INLINE_BYTES) return { ...result, encoding: "base64", data: to64(bytes) };
        if (!output) fail("需要支持流传输的 Netcatty 版本。");
        for (let i = 0; i < bytes.length; i += PART_BYTES) await output.write(bytes.subarray(i, i + PART_BYTES));
        await output.end();
        return { ...result, streamed: true };
      },
      async writeObject(invocation) {
        const { payload, cancellationToken } = invocation;
        checkKey(payload.key);
        const { session, api } = operation(cancellationToken);
        const bytes = await inputBytes(invocation);
        if ((await privateRepo(api, session.repository)).id !== session.repoId) fail("仓库已更换，请重新连接。");
        const state = await loadState(api, session.branch);
        assertRevision(payload.expectedRevision, state);
        const sha = await saveSnapshot(api, bytes);
        const same = state.versions[0]?.sha === sha;
        const limit = session.limit ?? state.limit;
        const versions = same ? state.versions.slice(0, limit + 1)
          : rotate(state.versions, { sha, date: Date.now() }, limit);
        if (same && limit === state.limit && versions.length === state.versions.length) {
          if ((await headInfo(api, session.branch)).head !== state.head) conflict();
          return { created: false, revision: state.head };
        }
        const revision = await publish(api, session, state, versions, "Netcatty: sync encrypted vault");
        return { created: !state.versions.length, revision };
      },
      async deleteObject({ payload, cancellationToken }) {
        checkKey(payload.key);
        const { session, api } = operation(cancellationToken);
        const state = await loadState(api, session.branch);
        assertRevision(payload.expectedRevision, state);
        if (!state.versions.length) return { deleted: false };
        await publish(api, session, state, [], "Netcatty: remove encrypted vault and snapshots");
        return { deleted: true };
      }
    };
    context.subscriptions.add(context.providers.register(ID + ".storage", "sync", handler));
    context.subscriptions.add(context.commands.registerCommand(ID + ".restore", async () => {
      const { session, api } = operation();
      const state = await loadState(api, session.branch);
      if (state.versions.length <= 1) fail("当前仓库还没有可恢复的历史版本。");
      const selected = await context.ui.quickPick("选择要恢复的历史版本", state.versions.slice(1).map(v => ({
        id: v.path, label: "#" + v.slot + " · " + new Date(v.date).toLocaleString(),
        description: "版本 " + v.sha.slice(0, 12)
      })));
      const version = state.versions.find(v => v.slot > 0 && v.path === selected);
      if (!version) return;
      const confirmed = await context.ui.confirm({ title: "恢复 GitHub 上的当前版本？",
        message: session.account.name + " 将切换到所选快照。请暂停各设备的自动同步，恢复后在云同步中选择优先云端并同步。",
        confirmLabel: "恢复云端版本", cancelLabel: "取消" });
      if (!confirmed) return;
      const versions = rotate(state.versions, { sha: version.sha, date: Date.now() }, session.limit ?? state.limit);
      await publish(api, session, state, versions, "Netcatty: restore encrypted snapshot");
      return { restored: true };
    }));
  }
};
