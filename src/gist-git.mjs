// Minimal Git smart HTTP v0 writer for Gist. A receive-pack update carries
// the observed old object ID. Git checks it under the reference lock.
import { PluginError } from "@netcatty/plugin-sdk";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = text => encoder.encode(text);
function join(parts) {
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) { bytes.set(p, offset); offset += p.length; }
  return bytes;
}
export function to64(bytes) {
  let str = "";
  for (let i = 0; i < bytes.length; i += 8192) str += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(str);
}
export const from64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const sha1 = async bytes => new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
export const digest = async bytes => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
export function conflict() {
  throw new PluginError("failed_precondition", "revision mismatch：云端版本已变更，已阻止覆盖。请在命令面板运行「GitHub Gist：查看并确认云端版本」，再重新同步。");
}
function packet(data) {
  return join([encode((data.length + 4).toString(16).padStart(4, "0")), data]);
}
function packetLines(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length;) {
    const header = decoder.decode(bytes.subarray(i, i + 4));
    const n = parseInt(header, 16);
    if (!/^[0-9a-f]{4}$/i.test(header) || (n !== 0 && n < 4) || i + n > bytes.length) {
      throw new PluginError("data_loss", "Git 响应格式异常。");
    }
    if (n) lines.push(decoder.decode(bytes.subarray(i + 4, i + n)).replace(/\n$/, ""));
    i += n || 4;
  }
  return lines;
}
export async function getRef(request) {
  const response = await request("/info/refs?service=git-receive-pack");
  const refs = packetLines(response).filter(l => /^[a-f0-9]{40} refs\//.test(l));
  const capabilities = refs[0]?.split("\0")[1]?.split(" ") ?? [];
  const branches = refs.map(l => l.split("\0")[0]).filter(l => l.slice(41).startsWith("refs/heads/"));
  if (branches.length !== 1 || !capabilities.includes("report-status")) {
    throw new PluginError("unavailable", "需要可写且只有一个分支的专用 Gist。");
  }
  return { head: branches[0].slice(0, 40), ref: branches[0].slice(41) };
}
const types = { commit: 1, tree: 2, blob: 3 };
async function object(type, bytes) {
  const id = await sha1(join([encode(type + " " + bytes.length + "\0"), bytes]));
  let len = bytes.length;
  const prefix = [(types[type] << 4) | (len & 15)];
  for (len = Math.floor(len / 16); len; len = Math.floor(len / 128)) {
    prefix[prefix.length - 1] |= 128;
    prefix.push(len & 127);
  }
  const compressed = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return { id, packed: join([Uint8Array.from(prefix), new Uint8Array(await new Response(compressed).arrayBuffer())]) };
}
export async function commitFiles(request, base, files, message) {
  const objects = [], treeRows = [];
  for (const name of Object.keys(files).sort()) {
    const blob = await object("blob", encode(files[name]));
    objects.push(blob);
    treeRows.push(encode("100644 " + name + "\0"), blob.id);
  }
  const tree = await object("tree", join(treeRows));
  const author = "Netcatty Sync <netcatty@users.noreply.github.com> " + Math.floor(Date.now() / 1000) + " +0000";
  const commit = await object("commit", encode("tree " + hex(tree.id) + "\nparent " + base.head +
    "\nauthor " + author + "\ncommitter " + author + "\n\n" + message + "\n"));
  objects.push(tree, commit);
  const unique = [...new Map(objects.map(o => [hex(o.id), o])).values()];
  const header = new Uint8Array(12);
  header.set(encode("PACK"));
  const view = new DataView(header.buffer);
  view.setUint32(4, 2); view.setUint32(8, unique.length);
  const pack = join([header, ...unique.map(o => o.packed)]);
  const head = hex(commit.id);
  const update = packet(encode(base.head + " " + head + " " + base.ref + "\0report-status\n"));
  const response = await request("/git-receive-pack", join([update, encode("0000"), pack, await sha1(pack)]));
  const lines = packetLines(response);
  if (!lines.includes("unpack ok") || !lines.includes("ok " + base.ref)) {
    if ((await getRef(request)).head !== base.head) conflict();
    throw new PluginError("unavailable", "GitHub 拒绝更新 Gist。请检查 Gist 写权限。");
  }
  return { head, ref: base.ref };
}
