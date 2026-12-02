const MAX_BODY_BYTES = 16 * 1024;
const RETENTION_SECONDS = 300;
const MAX_QUEUED_EVENTS = 100;
const MAX_EVENT_AGE_MS = 120_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "600",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ status: "ok", queueBackend: "durable_object" });
    }
    if (url.pathname === "/events/ingest") return ingest(request, env);
    if (url.pathname === "/events/ack") return acknowledge(request, env);
    if (url.pathname === "/events" && request.method === "GET") return poll(request, url, env);
    return json({ error: "not_found" }, 404);
  },
};

async function ingest(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!env.EVENTS_INGEST_TOKEN || !env.EVENT_QUEUE) return json({ error: "event_ingest_unavailable" }, 503);
  if (!authorized(request, env.EVENTS_INGEST_TOKEN)) return json({ error: "unauthorized" }, 401);

  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json({ error: "request_too_large" }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }

  const eventId = typeof body.eventId === "string" && /^[a-f0-9]{16,64}$/i.test(body.eventId)
    ? body.eventId.toLowerCase()
    : "";
  const cameraId = typeof body.cameraId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(body.cameraId)
    ? body.cameraId
    : "";
  const kind = body.kind === "motion" || body.kind === "camera_alert" ? body.kind : "";
  if (!eventId || !cameraId || !kind) return json({ error: "invalid_event" }, 400);

  const now = Date.now();
  const occurredAt = Number.isSafeInteger(body.occurredAt) ? body.occurredAt : now;
  if (occurredAt > now + 30_000 || now - occurredAt > MAX_EVENT_AGE_MS) {
    return json({ accepted: true, ignored: "stale_event" }, 202);
  }

  const event = {
    id: eventId,
    cameraId,
    cameraName: cleanText(body.cameraName, 80) || "Camera",
    kind,
    message: cleanText(body.message, 120) || (kind === "motion" ? "Motion detected" : "Camera alert"),
    occurredAt,
    enqueuedAt: now,
  };
  try {
    const result = await eventQueueRequest(env, "POST", "/enqueue", event);
    if (result?.accepted !== true) throw new Error("event_queue_write_failed");
    console.info(JSON.stringify({
      event: "camera_alert_queued",
      kind,
      queueBackend: "durable_object",
    }));
    return json({ accepted: true }, 202);
  } catch {
    return json({ error: "event_queue_unavailable" }, 503);
  }
}

async function acknowledge(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!env.EVENTS_READ_TOKEN || !env.EVENT_QUEUE) return json({ error: "event_ack_unavailable" }, 503);
  if (!authorized(request, env.EVENTS_READ_TOKEN)) return json({ error: "unauthorized" }, 401);
  let body;
  try {
    const text = await request.text();
    if (text.length > 1024) return json({ error: "request_too_large" }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  const id = typeof body?.id === "string" && /^[a-f0-9]{16,64}$/i.test(body.id) ? body.id.toLowerCase() : "";
  if (!id) return json({ error: "invalid_event_id" }, 400);
  try {
    const result = await eventQueueRequest(env, "POST", "/ack", { id });
    if (result?.acknowledged !== true) throw new Error("event_ack_failed");
    return json({ acknowledged: true });
  } catch {
    return json({ error: "event_queue_unavailable" }, 503);
  }
}

async function poll(request, url, env) {
  if (!env.EVENTS_READ_TOKEN || !env.EVENT_QUEUE) return json({ error: "event_poll_unavailable" }, 503);
  if (!authorized(request, env.EVENTS_READ_TOKEN)) return json({ error: "unauthorized" }, 401);
  const requestedAfter = Number(url.searchParams.get("after"));
  const after = Number.isSafeInteger(requestedAfter) && requestedAfter > 0
    ? requestedAfter
    : Date.now() - 30_000;
  try {
    const result = await eventQueueRequest(env, "GET", `/poll?after=${after}`);
    if (!Array.isArray(result?.events)) throw new Error("event_queue_read_failed");
    const events = result.events;
    return json({ events });
  } catch {
    return json({ error: "event_queue_unavailable" }, 503);
  }
}

async function eventQueueRequest(env, method, path, body) {
  const id = env.EVENT_QUEUE.idFromName("realme-camera-events");
  const stub = env.EVENT_QUEUE.get(id);
  const response = await stub.fetch(new Request(`https://event-queue.internal${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }));
  if (!response.ok) throw new Error("event_queue_storage_unavailable");
  return response.json();
}

function authorized(request, expected) {
  const supplied = /^Bearer (.+)$/.exec(request.headers.get("Authorization") || "")?.[1] || "";
  if (supplied.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < supplied.length; i++) diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function cleanText(value, limit) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

export class EventQueue {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/enqueue") {
      let event;
      try {
        event = await request.json();
      } catch {
        return json({ error: "invalid_event" }, 400);
      }
      if (!event || typeof event.id !== "string" || !Number.isSafeInteger(event.occurredAt)) {
        return json({ error: "invalid_event" }, 400);
      }

      const cutoff = Date.now() - RETENTION_SECONDS * 1000;
      let next;
      await this.ctx.storage.transaction(async (txn) => {
        const stored = await txn.get("event-queue");
        next = (Array.isArray(stored) ? stored : []).filter((item) =>
          item && Number.isSafeInteger(item.occurredAt) && item.occurredAt >= cutoff && item.id !== event.id);
        next.push(event);
        next.sort((a, b) => a.occurredAt - b.occurredAt || a.id.localeCompare(b.id));
        if (next.length > MAX_QUEUED_EVENTS) next.splice(0, next.length - MAX_QUEUED_EVENTS);
        await txn.put("event-queue", next);
      });
      await this.scheduleCleanup(next);
      return json({ accepted: true }, 202);
    }

    if (request.method === "POST" && url.pathname === "/ack") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid_request" }, 400);
      }
      if (!body || typeof body.id !== "string" || !/^[a-f0-9]{16,64}$/i.test(body.id)) {
        return json({ error: "invalid_event_id" }, 400);
      }
      let remaining;
      await this.ctx.storage.transaction(async (txn) => {
        const stored = await txn.get("event-queue");
        const events = Array.isArray(stored) ? stored : [];
        remaining = events.filter((item) => item && item.id !== body.id.toLowerCase());
        if (remaining.length) await txn.put("event-queue", remaining);
        else await txn.delete("event-queue");
      });
      await this.scheduleCleanup(remaining);
      return json({ acknowledged: true });
    }

    if (request.method === "GET" && url.pathname === "/poll") {
      const requestedAfter = Number(url.searchParams.get("after"));
      const after = Number.isSafeInteger(requestedAfter) && requestedAfter > 0
        ? requestedAfter
        : Date.now() - 30_000;
      const events = await this.removeExpired();
      await this.scheduleCleanup(events);
      return json({ events: events.filter((item) => item.occurredAt >= after) });
    }

    return json({ error: "not_found" }, 404);
  }

  async alarm() {
    const remaining = await this.removeExpired();
    await this.scheduleCleanup(remaining);
  }

  async removeExpired() {
    const cutoff = Date.now() - RETENTION_SECONDS * 1000;
    let events = [];
    await this.ctx.storage.transaction(async (txn) => {
      const stored = await txn.get("event-queue");
      const all = Array.isArray(stored) ? stored : [];
      events = all.filter((item) => item && Number.isSafeInteger(item.occurredAt) && item.occurredAt >= cutoff);
      if (events.length === 0) await txn.delete("event-queue");
      else if (events.length !== all.length) await txn.put("event-queue", events);
    });
    return events;
  }

  async scheduleCleanup(events) {
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (!events || events.length === 0) {
      if (currentAlarm !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const earliestExpiry = Math.min(...events.map((item) => item.occurredAt + RETENTION_SECONDS * 1000));
    if (currentAlarm === null || earliestExpiry < currentAlarm) {
      await this.ctx.storage.setAlarm(earliestExpiry);
    }
  }
}
