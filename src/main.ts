type ClassificationType = "none" | "deadline" | "event" | "needs_review";

type GmailMessage = GoogleAppsScript.Gmail.GmailMessage;

interface GeminiClassification {
  type: ClassificationType;
  should_track: boolean;
}

interface GeminiSummary {
  one_line: string;
  bullets: string[];
}

interface GeminiDeadline {
  date_time: string | null;
  is_all_day: boolean;
}

interface GeminiEvent {
  start: string | null;
  end: string | null;
  location: string | null;
  url: string | null;
}

interface GeminiExtracted {
  deadline: GeminiDeadline;
  event: GeminiEvent;
}

interface GeminiResult {
  version: string;
  classification: GeminiClassification;
  summary: GeminiSummary;
  extracted: GeminiExtracted;
}

type TaskStatus = "pending" | "approved" | "rejected";

interface TaskCandidate {
  taskId: string;
  messageId: string;
  subject: string;
  summary: GeminiSummary;
  classification: GeminiClassification;
  extracted: GeminiExtracted;
  status: TaskStatus;
}

const SCRIPT_PROP_KEYS = {
  GEMINI_API_KEY: "GEMINI_API_KEY",
  DISCORD_WEBHOOK_URL: "DISCORD_WEBHOOK_URL",
  LAST_RUN_AT: "LAST_RUN_AT"
} as const;

/**
 * 日次トリガーから呼ばれるメインエントリーポイント。
 * 1日1回の実行で、対象期間内のメールをすべてまとめて1回のGemini呼び出しで処理する。
 * これにより、RPM=5 / RPD=20 の制約を確実に満たす。
 */
function main(): void {
  const now = new Date();
  const since = getSinceDate();

  const messages = fetchRecentMessages(since);
  if (messages.length === 0) {
    console.log("No recent messages found.");
    saveLastRunAt(now);
    return;
  }

  const candidates: TaskCandidate[] = [];

  const geminiResults = summarizeMessagesWithGemini(messages);
  if (!geminiResults) {
    console.log("Gemini summarization failed.");
    saveLastRunAt(now);
    return;
  }

  for (let i = 0; i < messages.length && i < geminiResults.length; i++) {
    const message = messages[i];
    const geminiResult = geminiResults[i];

    const classification = geminiResult.classification;
    if (!classification.should_track) continue;

    if (classification.type !== "deadline" && classification.type !== "event") {
      continue;
    }

    const taskId = Utilities.getUuid();

    candidates.push({
      taskId,
      messageId: message.getId(),
      subject: message.getSubject(),
      summary: geminiResult.summary,
      classification,
      extracted: geminiResult.extracted,
      status: "pending"
    });
  }

  if (candidates.length > 0) {
    storeTaskCandidates(candidates);
    postDiscordApprovalRequests(candidates);
  } else {
    console.log("No task candidates found.");
  }

  saveLastRunAt(now);
}

function getSinceDate(): Date {
  const props = PropertiesService.getScriptProperties();
  const lastRunStr = props.getProperty(SCRIPT_PROP_KEYS.LAST_RUN_AT);
  if (!lastRunStr) {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return d;
  }
  const last = new Date(lastRunStr);
  if (isNaN(last.getTime())) {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return d;
  }
  return last;
}

function saveLastRunAt(date: Date): void {
  const props = PropertiesService.getScriptProperties();
  props.setProperty(SCRIPT_PROP_KEYS.LAST_RUN_AT, date.toISOString());
}

function fetchRecentMessages(since: Date): GmailMessage[] {
  // 過去1日以内かつ「プロモーション」「ソーシャル」タブを除外
  const query = 'newer_than:1d -category:promotions -category:social';
  const threads = GmailApp.search(query, 0, 100);
  const messages: GmailMessage[] = [];

  threads.forEach(thread => {
    const msgs = thread.getMessages();
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg.getDate() >= since) {
      messages.push(lastMsg);
    }
  });

  return messages;
}

function summarizeMessagesWithGemini(messages: GmailMessage[]): GeminiResult[] | null {
  const apiKey = getRequiredScriptProperty(SCRIPT_PROP_KEYS.GEMINI_API_KEY);
  const content = buildPromptFromMessages(messages);

  const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent";

  const payload = {
    contents: [
      {
        parts: [
          {
            text: content
          }
        ]
      }
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: {
        type: "array",
        items: {
          type: "object",
          properties: {
            version: { type: "string" },
            classification: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: ["none", "deadline", "event", "needs_review"]
                },
                should_track: { type: "boolean" }
              },
              required: ["type", "should_track"]
            },
            summary: {
              type: "object",
              properties: {
                one_line: { type: "string" },
                bullets: {
                  type: "array",
                  items: { type: "string" }
                }
              },
              required: ["one_line", "bullets"]
            },
            extracted: {
              type: "object",
              properties: {
                deadline: {
                  type: "object",
                  properties: {
                    date_time: {
                      type: ["string", "null"],
                      format: "date-time"
                    },
                    is_all_day: { type: "boolean" }
                  },
                  required: ["date_time", "is_all_day"]
                },
                event: {
                  type: "object",
                  properties: {
                    start: {
                      type: ["string", "null"],
                      format: "date-time"
                    },
                    end: {
                      type: ["string", "null"],
                      format: "date-time"
                    },
                    location: {
                      type: ["string", "null"]
                    },
                    url: {
                      type: ["string", "null"]
                    }
                  },
                  required: ["start", "end", "location", "url"]
                }
              },
              required: ["deadline", "event"]
            }
          },
          required: ["version", "classification", "summary", "extracted"]
        }
      }
    }
  };

  const params: GoogleAppsScript.URL_Fetch.URLFetchRequestOptions = {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  const response = UrlFetchApp.fetch(`${url}?key=${apiKey}`, params);
  const code = response.getResponseCode();
  if (code !== 200) {
    console.error("Gemini API error", code, response.getContentText());
    return null;
  }

  const body = JSON.parse(response.getContentText()) as any;
  const text = body.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    console.error("Gemini response missing text", body);
    return null;
  }

  try {
    const result = JSON.parse(text) as GeminiResult[];
    return result;
  } catch (e) {
    console.error("Failed to parse Gemini JSON", e, text);
    return null;
  }
}

function buildPromptFromMessages(messages: GmailMessage[]): string {
  const header = `
あなたはGmailメールから締切・イベント情報を抽出するアシスタントです。

この後に複数のメールが並びます。メールiに対応する要約結果を、同じ順番の配列として出力してください。
配列の各要素は次のスキーマに従うオブジェクトとします。

スキーマ（配列の各要素）:
{
  "version": "1.0",
  "classification": {
    "type": "none | deadline | event | needs_review",
    "should_track": true
  },
  "summary": {
    "one_line": "string",
    "bullets": ["string"]
  },
  "extracted": {
    "deadline": {
      "date_time": "ISO8601 or null",
      "is_all_day": false
    },
    "event": {
      "start": "ISO8601 or null",
      "end": "ISO8601 or null",
      "location": "string or null",
      "url": "string or null"
    }
  }
}

制約:
- 出力は上記オブジェクトの配列1つのみとし、コードブロックや説明文は書かないでください。
- 配列のi番目の要素は、メールiに対応させてください。
- 日時は分かる限りISO8601形式（タイムゾーン付き）で出力してください。分からなければnullにしてください。
- 追跡不要なメールの場合は type を "none" とし、should_track を false に設定してください。
- 締切メールは type を "deadline"、イベントメールは type を "event" にしてください。
- 内容が曖昧で自信がない場合は type を "needs_review" にしてください。
`.trim();

  const parts: string[] = [header, "", "=== メール一覧 ==="];

  messages.forEach((message, index) => {
    const i = index + 1;
    const plainBody = message.getPlainBody() || "";
    const subject = message.getSubject() || "";

    parts.push(`\n[メール${i}]\n件名: ${subject}\n本文:\n${plainBody}`);
  });

  return parts.join("\n");
}

function storeTaskCandidates(candidates: TaskCandidate[]): void {
  const props = PropertiesService.getScriptProperties();
  const key = "TASK_CANDIDATES";
  const existingRaw = props.getProperty(key);
  const existing: TaskCandidate[] = existingRaw ? JSON.parse(existingRaw) : [];
  const merged = existing.concat(candidates);
  props.setProperty(key, JSON.stringify(merged));
}

function loadTaskCandidates(): TaskCandidate[] {
  const props = PropertiesService.getScriptProperties();
  const key = "TASK_CANDIDATES";
  const raw = props.getProperty(key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as TaskCandidate[];
    return parsed;
  } catch (e) {
    console.error("Failed to parse TASK_CANDIDATES", e, raw);
    return [];
  }
}

function postDiscordApprovalRequests(candidates: TaskCandidate[]): void {
  const webhookUrl = getRequiredScriptProperty(SCRIPT_PROP_KEYS.DISCORD_WEBHOOK_URL);
  const scriptUrl = ScriptApp.getService().getUrl();
  const props = PropertiesService.getScriptProperties();
  const configuredBaseUrl = props.getProperty("APP_BASE_URL");
  const baseUrl = scriptUrl || configuredBaseUrl;

  if (!baseUrl) {
    console.error(
      'Base URL for approval links is not configured. Deploy this script as a Web App or set "APP_BASE_URL" in Script Properties.'
    );
    return;
  }

  candidates.forEach(candidate => {
    const approveUrl = `${baseUrl}?action=approve&taskId=${encodeURIComponent(candidate.taskId)}`;
    const rejectUrl = `${baseUrl}?action=reject&taskId=${encodeURIComponent(candidate.taskId)}`;

    const embed = {
      title: candidate.subject,
      description: candidate.summary.one_line,
      fields: [
        {
          name: "分類",
          value: candidate.classification.type,
          inline: true
        }
      ]
    };

    const payload = {
      embeds: [embed],
      components: [
        {
          type: 1, // ACTION_ROW
          components: [
            {
              type: 2, // BUTTON
              style: 5, // LINK style
              label: "✅ カレンダーに登録",
              url: approveUrl
            },
            {
              type: 2, // BUTTON
              style: 5, // LINK style
              label: "🚫 スキップ",
              url: rejectUrl
            }
          ]
        }
      ]
    };

    const params: GoogleAppsScript.URL_Fetch.URLFetchRequestOptions = {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    };

    const res = UrlFetchApp.fetch(webhookUrl, params);
    if (res.getResponseCode() >= 300) {
      console.error("Failed to post to Discord", res.getResponseCode(), res.getContentText());
    }
  });
}

function getRequiredScriptProperty(key: string): string {
  const props = PropertiesService.getScriptProperties();
  const value = props.getProperty(key);
  if (!value) {
    throw new Error(`Script property "${key}" is not set.`);
  }
  return value;
}

function doGet(e: GoogleAppsScript.Events.DoGet): GoogleAppsScript.HTML.HtmlOutput {
  const params = e.parameter;
  const action = params.action;
  const taskId = params.taskId;

  if (!action || !taskId) {
    return HtmlService.createHtmlOutput("Invalid request.");
  }

  const candidates = loadTaskCandidates();
  const index = candidates.findIndex(c => c.taskId === taskId);
  if (index === -1) {
    return HtmlService.createHtmlOutput("Task not found or expired.");
  }

  const candidate = candidates[index];
  if (candidate.status !== "pending") {
    return HtmlService.createHtmlOutput("This task is already processed.");
  }

  let message = "";

  if (action === "approve") {
    const success = createCalendarEventForCandidate(candidate);
    if (!success) {
      return HtmlService.createHtmlOutput("Failed to create calendar event.");
    }
    candidate.status = "approved";
    message = "Calendar event has been created.";
    notifyDiscordResult(candidate, "approved");
  } else if (action === "reject") {
    candidate.status = "rejected";
    message = "Task has been skipped.";
    notifyDiscordResult(candidate, "rejected");
  } else {
    return HtmlService.createHtmlOutput("Unknown action.");
  }

  candidates[index] = candidate;
  const props = PropertiesService.getScriptProperties();
  props.setProperty("TASK_CANDIDATES", JSON.stringify(candidates));

  return HtmlService.createHtmlOutput(message);
}

function createCalendarEventForCandidate(candidate: TaskCandidate): boolean {
  try {
    const calendar = CalendarApp.getDefaultCalendar();
    const classificationType = candidate.classification.type;

    if (classificationType === "deadline") {
      const deadline = candidate.extracted.deadline;
      if (!deadline.date_time) {
        console.log("No deadline date_time, skip calendar creation.", candidate);
        return false;
      }
      const date = new Date(deadline.date_time);
      if (deadline.is_all_day) {
        calendar.createAllDayEvent(candidate.subject, date, {
          description: candidate.summary.one_line
        });
      } else {
        const end = new Date(date.getTime() + 60 * 60 * 1000);
        calendar.createEvent(candidate.subject, date, end, {
          description: candidate.summary.one_line
        });
      }
      return true;
    }

    if (classificationType === "event") {
      const event = candidate.extracted.event;
      if (!event.start) {
        console.log("No event start, skip calendar creation.", candidate);
        return false;
      }
      const start = new Date(event.start);
      const end = event.end ? new Date(event.end) : new Date(start.getTime() + 60 * 60 * 1000);

      calendar.createEvent(candidate.subject, start, end, {
        location: event.location || undefined,
        description: candidate.summary.one_line + (event.url ? `\nURL: ${event.url}` : "")
      });
      return true;
    }

    console.log("Unsupported classification type for calendar creation.", classificationType);
    return false;
  } catch (e) {
    console.error("Failed to create calendar event", e, candidate);
    return false;
  }
}

function notifyDiscordResult(candidate: TaskCandidate, result: "approved" | "rejected"): void {
  try {
    const webhookUrl = getRequiredScriptProperty(SCRIPT_PROP_KEYS.DISCORD_WEBHOOK_URL);
    const statusText = result === "approved" ? "✅ カレンダーに登録しました" : "🚫 スキップしました";

    const lines: string[] = [];
    lines.push(statusText);
    lines.push(`件名: ${candidate.subject}`);
    lines.push(`分類: ${candidate.classification.type}`);
    lines.push(`概要: ${candidate.summary.one_line}`);

    const payload = {
      content: lines.join("\n")
    };

    const params: GoogleAppsScript.URL_Fetch.URLFetchRequestOptions = {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    };

    const res = UrlFetchApp.fetch(webhookUrl, params);
    if (res.getResponseCode() >= 300) {
      console.error("Failed to post result to Discord", res.getResponseCode(), res.getContentText());
    }
  } catch (e) {
    console.error("Failed to notify Discord result", e, candidate);
  }
}

