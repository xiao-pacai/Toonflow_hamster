import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, writeAtomic } from "@toonflow/file";
import { z } from "zod";
import type { Tool } from "@earendil-works/pi-ai";
import { thinkingLevels, type ReasoningEfforts } from "@/lib/modelReasoning";
import { stopProcessTree } from "@/utils/media/provider";
import type { HeadlessAdapter } from "./adapters";
import type { PromptBlock } from "./index";

const children = new Set<Bun.Subprocess>();
process.once("exit", () => { for (const child of children) stopProcessTree(child); });

async function run(adapter: HeadlessAdapter, args: string[], cwd: string, input = "", signal?: AbortSignal) {
  const executable = Bun.which(adapter.command);
  if (!executable) throw new Error("未找到 " + adapter.command + "，请检查本机命令行安装路径并重启 Toonflow");
  const timeout = AbortSignal.timeout(input ? 600000 : 45000);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  abort.throwIfAborted();
  const child = Bun.spawn([executable, ...args], {
    cwd, windowsHide: true, detached: process.platform !== "win32",
    stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
  });
  children.add(child);
  const cancel = () => stopProcessTree(child);
  abort.addEventListener("abort", cancel, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error(adapter.label + " 响应超时");
    if (code !== 0) {
      if (/authentication required|not logged in|login required|please (log|sign) in|unauthorized/i.test(stderr + stdout)) throw new Error(adapter.loginHint);
      throw new Error(adapter.label + " 调用失败，" + (stderr.trim().split("\n").at(-1)?.slice(-400) || "退出码 " + code));
    }
    return stdout;
  } finally {
    abort.removeEventListener("abort", cancel);
    children.delete(child);
    if (child.exitCode === null) cancel();
  }
}

type Choice = { id: string; label: string; reasoningEfforts: ReasoningEfforts };
export async function headlessModels(adapter: HeadlessAdapter, ids: string[]) {
  const models: Choice[] = [{ id: "default", label: adapter.label + "（本机默认）", reasoningEfforts: false }];
  if (adapter.id === "codex") {
    const catalog = JSON.parse(await run(adapter, ["debug", "models"], tmpdir()));
    for (const item of catalog.models) {
      if (item.visibility !== "list" || !item.slug) continue;
      const levels = thinkingLevels.filter(level => level !== "off" && item.supported_reasoning_levels?.some((entry: { effort: string }) => entry.effort === level));
      models.push({ id: item.slug, label: item.display_name || item.slug,
        reasoningEfforts: levels.length ? Object.fromEntries(levels.map(level => [level, level])) : false });
    }
  } else {
    const catalog = await run(adapter, ["models"], tmpdir());
    for (const line of catalog.split(/\r?\n/)) {
      const [id, label] = line.trim().split("\t");
      if (id && label) models.push({ id, label, reasoningEfforts: false });
    }
  }
  return ids.length ? models.filter(item => ids.includes(item.id)) : models;
}

// 有工具时仅返回本轮的工具意图，名称按当轮工具清单核对，参数再由 Toonflow 原有的执行器校验。
const replySchema = z.strictObject({
  text: z.string(),
  calls: z.array(z.strictObject({ name: z.string(), arguments: z.string() })).max(32),
});
const objectSchema = z.record(z.string(), z.json());
const agySettings = JSON.stringify({ permissions: {
  deny: ["command(*)", "unsandboxed(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
} });

export async function requestHeadless(adapter: HeadlessAdapter, model: string, blocks: PromptBlock[], tools: Tool[], effort?: string, signal?: AbortSignal) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(model)) throw new Error("命令行模型 ID 格式无效");
  const codex = adapter.id === "codex";
  const directory = await mkdtemp(join(tmpdir(), "toonflowChat"));
  try {
    const args = codex
      ? ["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--disable", "shell_tool",
        "--disable", "plugins", "--disable", "apps", "--disable", "multi_agent", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0", "--json"]
      : ["--no-server", "--disable-slash-commands", "--settings", agySettings, "--sandbox", "--input-format", "stream-json", "--output-format", "stream-json"];
    if (model !== "default") args.push("--model", model);
    if (codex && effort && thinkingLevels.some(level => level === effort && level !== "off")) args.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
    let prompt = "";
    let images = 0;
    for (const block of blocks) {
      if (block.type === "text") { prompt += block.text; continue; }
      if (!codex) throw new Error("Antigravity 命令行仅支持文本，请改用 Codex 发送图片");
      const extension = /^image\/(png|webp|jpeg|jpg|gif)$/i.exec(block.mimeType)?.[1];
      if (!extension || ++images > 32) throw new Error("请使用 PNG、JPEG、WebP 或 GIF 图片，单次最多 32 张");
      const file = join(directory, "image" + images + "." + extension);
      await writeAtomic(file, Buffer.from(block.data, "base64"), { mode: 0o600 });
      args.push("--image", file);
      prompt += "[附图 " + images + "]";
    }
    if (tools.length) {
      const schemaPath = join(directory, "reply.json");
      await writeAtomic(schemaPath, JSON.stringify(z.toJSONSchema(replySchema)), { mode: 0o600 });
      args.push(codex ? "--output-schema" : "--json-schema", schemaPath);
      prompt += "\n本轮只能通过结构化回复请求 Toonflow 工具，不得使用命令行自身的工具。text 填写给用户的回答，calls 为工具请求数组，"
        + "每项的 name 必须来自本轮清单，arguments 填写参数对象序列化后的 JSON 字符串。不需调用时 calls 为空数组。不要伪造结果。\n"
        + JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters })));
    }
    if (codex) args.push("-");
    const input = codex ? prompt : JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";
    const output = await run(adapter, args, directory, input, signal);
    let answer = "";
    let usage;
    for (const line of output.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (codex) {
        if (event.type === "item.completed" && event.item?.type === "agent_message") answer = event.item.text;
        if (event.type === "turn.failed") throw new Error(event.error?.message || "Codex 对话失败");
        if (event.type === "turn.completed") usage = event.usage;
      } else if (event.event === "result") {
        const result = event.result;
        if (result.status !== "SUCCESS") throw new Error(result.error || "Antigravity 对话失败");
        answer = result.response;
        usage = result.usage;
      }
    }
    if (!answer?.trim()) throw new Error(adapter.label + " 未返回内容，请检查登录状态和模型权限");
    const reply = tools.length ? replySchema.parse(JSON.parse(answer)) : { text: answer, calls: [] };
    const calls = reply.calls.map(call => {
      if (!tools.some(tool => tool.name === call.name)) throw new Error("模型请求了未开放的工具 " + call.name);
      return { name: call.name, input: objectSchema.parse(JSON.parse(call.arguments)) };
    });
    if (!reply.text.trim() && !calls.length) throw new Error(adapter.label + " 返回了空回复");
    return { text: reply.text, calls, input: Number(usage?.input_tokens ?? 0), output: Number(usage?.output_tokens ?? 0) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
