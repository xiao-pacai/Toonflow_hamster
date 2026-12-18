type Context = {
  config: { apiKey?: string };
  tool: { fetch: typeof fetch; errorMessage: (value: unknown) => string };
};
type Image = { type: string; mimeType?: string; data?: string };
type VisualRequest = { model: string; prompt: string; ratio?: string; images?: Image[] };
type Video = VisualRequest & {
  mode?: string; firstFrame?: Image; lastFrame?: Image; duration?: number; resolution?: string;
};
type Output = { type: string; data?: string; mime_type?: string; text?: string };
type Interaction = { steps?: { type: string; content?: Output[] }[]; status?: string; error?: unknown };

function imagePart(image: Image) {
  if (image.type !== "base64" || !image.data || !image.mimeType?.startsWith("image/")) throw new Error("请使用工作区中的参考图片");
  return { type: "image", mime_type: image.mimeType, data: image.data };
}

async function generate(context: Context, mediaType: "image" | "audio" | "video", body: Record<string, unknown>) {
  const key = context.config.apiKey?.trim();
  if (!key) throw new Error("请在媒体模型中配置 Google Gemini API Key");
  const response = await context.tool.fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ ...body, store: false }),
  });
  if (!response.ok) {
    const reason = context.tool.errorMessage(await response.text());
    throw new Error(`Google Gemini 请求失败（${response.status}）${reason}`);
  }
  const result = await response.json() as Interaction;
  if (result.error) throw new Error(context.tool.errorMessage(result.error) || "Google Gemini 生成失败");
  const parts = result.steps?.filter(step => step.type === "model_output").flatMap(step => step.content ?? []) ?? [];
  const assets = parts.filter(part => part.type === mediaType && part.data).map(part => ({
    mediaType, type: "base64" as const, data: part.data!,
    mimeType: part.mime_type ?? ({ image: "image/png", audio: "audio/wav", video: "video/mp4" })[mediaType],
  }));
  if (!assets.length) throw new Error(parts.find(part => part.text)?.text || `Google Gemini 未返回媒体，状态为 ${result.status ?? "未知"}`);
  return assets;
}

export default {
  id: "googleGemini",
  label: "Google Gemini",
  version: "1.0.0",
  readme: "直连 Google Gemini API，生成按 Google 项目计费。首尾帧视频按首图、尾图顺序提交，时长 3 至 10 秒。配音返回 WAV。",
  rules: [{
    type: "input", field: "apiKey", title: "Gemini API Key", value: "",
    props: { type: "password", showPassword: true, autocomplete: "off" },
  }],
  models: [
    {
      id: "gemini-3.1-flash-image", label: "Gemini 3.1 Flash Image", type: "image",
      mode: ["text", "singleImage", "multiReference"], imageSizes: ["1K", "2K", "4K"],
      imageRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "4:5", "5:4", "21:9"],
    },
    {
      id: "gemini-omni-1.2-flash", label: "Gemini Omni 1.2 Flash", type: "video",
      mode: ["startEndRequired", "singleImage", "text"], audio: true,
      durationResolutionMap: [{ duration: [3, 4, 5, 6, 7, 8, 9, 10], resolution: ["720p", "360p", "1080p"], ratio: ["16:9", "9:16"] }],
    },
    {
      id: "gemini-3.8-flash-tts", label: "Gemini 3.8 Flash TTS", type: "audio",
      voices: [{ title: "Kore", voice: "Kore" }, { title: "Puck", voice: "Puck" }],
    },
  ],
  async generateImage(this: Context, request: VisualRequest & { size?: string }) {
    return generate(this, "image", {
      model: request.model, input: [...(request.images ?? []).map(imagePart), { type: "text", text: request.prompt }],
      response_format: { type: "image", aspect_ratio: request.ratio, image_size: request.size, mime_type: "image/png" },
    });
  },
  async generateAudio(this: Context, request: { model: string; text?: string; voice?: string }) {
    if (!request.text?.trim()) throw new Error("请输入配音文本");
    return generate(this, "audio", {
      model: request.model, input: [{ type: "user_input", content: [{ type: "text", text: request.text }] }],
      response_format: { type: "audio" }, generation_config: { speech_config: [{ voice: request.voice || "Kore" }] },
    });
  },
  async generateVideo(this: Context, request: Video) {
    const duration = request.duration ?? 5;
    if (!Number.isInteger(duration) || duration < 3 || duration > 10) throw new Error("请选择 3 至 10 秒的整数时长");
    const frames = request.firstFrame ? [request.firstFrame] : request.images ?? [];
    if (request.lastFrame) {
      if (!request.firstFrame) throw new Error("视频尾帧需要配套首帧");
      frames.push(request.lastFrame);
    }
    if (request.mode === "startEndRequired" && (!request.firstFrame || !request.lastFrame)) throw new Error("请连接视频首帧和尾帧");
    if (request.mode === "singleImage" && frames.length !== 1) throw new Error("请提供一张视频首帧");
    return generate(this, "video", {
      model: request.model, input: [...frames.map(imagePart), { type: "text", text: request.prompt }],
      response_format: { type: "video", aspect_ratio: request.ratio, resolution: request.resolution, duration: duration + "s" },
    });
  },
};
