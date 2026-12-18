import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, rm, writeAtomic } from "@toonflow/file";
import { z } from "zod";
import type { Tool } from "@earendil-works/pi-ai";
import { thinkingLevels, type ReasoningEfforts } from "@/lib/modelReasoning";
import { stopProcessTree } from "@/utils/media/provider";
import { headlessAdapters, type AcpAdapter, type HeadlessAdapter } from "./adapters";
import type { PromptBlock } from "./prompt";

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

// agy 的 stream-json 只接受文本。图片走 ACP，使用独立的主助手配置，不挂载 MCP，也不放行任何原生工具。
export const antigravityVision: AcpAdapter = {
  ...headlessAdapters.antigravity,
  checkVersion(version) {
    if (!Bun.semver.satisfies(version, "^1.6.0")) throw new Error("Antigravity 图片输入需要 1.6.0 或更新的 1.x 版本");
  },
  async prepare({ directory }) {
    const agents = join(directory, "workspace", ".agents", "agents");
    await mkdir(agents, { recursive: true });
    const agentPrompt = `---
name: toonflow
description: Toonflow 图文对话
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: []
---
你是 Toonflow 的图文助手。根据对话和附图继续回答。仅通过指定的结构化回复请求 Toonflow 工具，不能使用命令行工具。`;
    await writeAtomic(join(agents, "toonflow.md"), agentPrompt, { mode: 0o600 });
    return { args: ["acp", "--agent", "toonflow", "--disable-telemetry", "--include-default-customizations=false", "--sandbox"] };
  },
  async audit() {},
  toonflowTool: () => undefined,
  exitReason: stderr => stderr.trim().split("\n").at(-1)?.slice(-400),
};

type CliAnswer = { answer: string; input: number; output: number; cacheRead?: number };

function parseCliJson(adapter: HeadlessAdapter, text: string, field: string) {
  try { return JSON.parse(text); }
  catch {
    // 警告可能带有示例 JSON，整条都视为错误，不能从中截取并执行工具。
    if (adapter.id === "antigravity" && text.trimStart().startsWith("⚠")) {
      throw new Error("Antigravity 请求失败：" + text.trim().slice(0, 500));
    }
    throw new Error(adapter.label + " 返回的" + field + "不是有效的 JSON，本轮未执行工具。请重试。");
  }
}

async function runHeadless(adapter: HeadlessAdapter, model: string, blocks: PromptBlock[], structured: boolean, effort?: string, signal?: AbortSignal): Promise<CliAnswer> {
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
      images++;
      const file = join(directory, "image" + images + "." + block.mimeType.slice(6));
      await writeAtomic(file, Buffer.from(block.data, "base64"), { mode: 0o600 });
      args.push("--image", file);
      prompt += "[附图 " + images + "]";
    }
    if (structured) {
      const schemaPath = join(directory, "reply.json");
      await writeAtomic(schemaPath, JSON.stringify(z.toJSONSchema(replySchema)), { mode: 0o600 });
      args.push(codex ? "--output-schema" : "--json-schema", schemaPath);
    }
    if (codex) args.push("-");
    const stdin = codex ? prompt : JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";
    const output = await run(adapter, args, directory, stdin, signal);
    let answer = "";
    let usage;
    for (const line of output.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = parseCliJson(adapter, line, "响应事件");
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
    const input = Number(usage?.input_tokens ?? 0);
    // Codex 上报的 input_tokens 已包含缓存命中，宿主把两者分列统计。
    const cached = codex ? usage?.cached_input_tokens : 0;
    const cacheRead = Number.isSafeInteger(cached) && cached > 0 ? Math.min(input, cached) : 0;
    return { answer, input, cacheRead, output: Number(usage?.output_tokens ?? 0) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function requestHeadless(adapter: HeadlessAdapter, model: string, blocks: PromptBlock[], tools: Tool[],
  requestVision: (prompt: PromptBlock[]) => Promise<CliAnswer>, effort?: string, signal?: AbortSignal) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(model)) throw new Error("命令行模型 ID 格式无效");
  const images = blocks.filter(block => block.type === "image");
  if (images.length > 32 || images.some(block => !/^image\/(png|webp|jpeg|jpg|gif)$/i.test(block.mimeType))) {
    throw new Error("请使用 PNG、JPEG、WebP 或 GIF 图片，单次最多 32 张");
  }
  const vision = adapter.id === "antigravity" && images.length > 0;
  const { answer, input, output, cacheRead = 0 } = vision ? await requestVision(blocks) : await runHeadless(adapter, model, blocks, !!tools.length, effort, signal);
  if (!answer?.trim()) throw new Error(adapter.label + " 未返回内容，请检查登录状态和模型权限");
  if (!tools.length) return { text: answer, calls: [], input, output, cacheRead };
  // ACP 不提供 --json-schema。只去掉包住整条回复的代码围栏，不能从普通回答里截取示例当作调用。
  const json = vision ? answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1") : answer;
  const parsed = replySchema.safeParse(parseCliJson(adapter, json, "工具回复"));
  if (!parsed.success) throw new Error(adapter.label + " 返回的工具回复格式不正确，本轮未执行工具。请重试。");
  const reply = parsed.data;
  const calls = reply.calls.map(call => {
    if (!tools.some(tool => tool.name === call.name)) throw new Error("模型请求了未开放的工具 " + call.name);
    const args = objectSchema.safeParse(parseCliJson(adapter, call.arguments, "工具参数"));
    if (!args.success) throw new Error(adapter.label + " 返回的工具参数必须是 JSON 对象，本轮未执行工具。请重试。");
    return { name: call.name, input: args.data };
  });
  if (!reply.text.trim() && !calls.length) throw new Error(adapter.label + " 返回了空回复");
  return { text: reply.text, calls, input, output, cacheRead };
}
