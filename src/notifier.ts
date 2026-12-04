import { hmacSha256 } from "./auth.ts";
import type { DeliveryResult, Env } from "./types.ts";

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

async function postJson(url: string, body: unknown): Promise<Record<string, unknown>> {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  try {
    return (text.trim() ? JSON.parse(text) : {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function sendBark(
  barkUrl: string,
  title: string,
  content: string,
  isUrgent: boolean,
): Promise<void> {
  const payload: Record<string, unknown> = {
    title,
    body: content,
    group: "天气提醒",
  };
  if (isUrgent) payload.level = "timeSensitive";
  const resp = await postJson(barkUrl.replace(/\/+$/, ""), payload);
  if (resp.code !== undefined && resp.code !== 200) {
    throw new Error(`Bark error: ${JSON.stringify(resp)}`);
  }
}

export async function sendNotifications(
  env: Partial<Env>,
  title: string,
  content: string,
  isUrgent = false,
): Promise<DeliveryResult[]> {
  const tasks: Array<{ name: string; run: () => Promise<void> }> = [];

  if (env.BARK_URL?.trim()) {
    const url = env.BARK_URL.trim();
    tasks.push({ name: "Bark", run: () => sendBark(url, title, content, isUrgent) });
  }

  if (env.WECOM_WEBHOOK?.trim()) {
    const url = env.WECOM_WEBHOOK.trim();
    tasks.push({
      name: "企业微信",
      run: async () => {
        const resp = await postJson(url, {
          msgtype: "markdown",
          markdown: { content: `### ${title}\n${content}` },
        });
        if (Number(resp.errcode || 0) !== 0) throw new Error(JSON.stringify(resp));
      },
    });
  }

  if (env.FEISHU_WEBHOOK?.trim()) {
    const url = env.FEISHU_WEBHOOK.trim();
    const secret = env.FEISHU_SECRET?.trim() || "";
    tasks.push({
      name: "飞书",
      run: async () => {
        const payload: Record<string, unknown> = {
          msg_type: "text",
          content: { text: `${title}\n\n${content}` },
        };
        if (secret) {
          const ts = String(Math.floor(Date.now() / 1000));
          const sig = await hmacSha256(`${ts}\n${secret}`, "");
          payload.timestamp = ts;
          payload.sign = toBase64(sig);
        }
        const resp = await postJson(url, payload);
        if (Number(resp.code || 0) !== 0 && Number(resp.StatusCode || 0) !== 0) {
          throw new Error(JSON.stringify(resp));
        }
      },
    });
  }

  if (env.DINGTALK_WEBHOOK?.trim()) {
    const baseUrl = env.DINGTALK_WEBHOOK.trim();
    const secret = env.DINGTALK_SECRET?.trim() || "";
    tasks.push({
      name: "钉钉",
      run: async () => {
        let targetUrl = baseUrl;
        if (secret) {
          const ts = String(Date.now());
          const sig = await hmacSha256(secret, `${ts}\n${secret}`);
          const sep = targetUrl.includes("?") ? "&" : "?";
          targetUrl = `${targetUrl}${sep}timestamp=${ts}&sign=${encodeURIComponent(toBase64(sig))}`;
        }
        const resp = await postJson(targetUrl, {
          msgtype: "markdown",
          markdown: { title, text: `### ${title}\n\n${content}` },
        });
        if (Number(resp.errcode || 0) !== 0) throw new Error(JSON.stringify(resp));
      },
    });
  }

  if (env.SERVERCHAN_KEY?.trim()) {
    const key = env.SERVERCHAN_KEY.trim();
    tasks.push({
      name: "Server酱",
      run: async () => {
        const resp = await postJson(`https://sctapi.ftqq.com/${key}.send`, {
          title,
          desp: content,
        });
        if (Number(resp.code || 0) !== 0) throw new Error(JSON.stringify(resp));
      },
    });
  }

  if (env.PUSHPLUS_TOKEN?.trim()) {
    const token = env.PUSHPLUS_TOKEN.trim();
    tasks.push({
      name: "PushPlus",
      run: async () => {
        const resp = await postJson("https://www.pushplus.plus/send", {
          token,
          title,
          content,
          template: "markdown",
        });
        if (resp.code !== undefined && resp.code !== 200) throw new Error(JSON.stringify(resp));
      },
    });
  }

  if (env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_CHAT_ID?.trim()) {
    const token = env.TELEGRAM_BOT_TOKEN.trim();
    const chatId = env.TELEGRAM_CHAT_ID.trim();
    tasks.push({
      name: "Telegram",
      run: async () => {
        const resp = await postJson(`https://api.telegram.org/bot${token}/sendMessage`, {
          chat_id: chatId,
          text: `${title}\n\n${content}`,
        });
        if (!resp.ok) throw new Error(JSON.stringify(resp));
      },
    });
  }

  const results: DeliveryResult[] = [];
  for (const task of tasks) {
    try {
      await task.run();
      results.push({ channel: task.name, ok: true });
    } catch (err) {
      results.push({
        channel: task.name,
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}
