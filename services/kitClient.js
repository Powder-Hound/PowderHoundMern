/**
 * Kit API v4 client. Sends X-Kit-Api-Key and never includes that value in errors.
 * Sequence enrollment is a separate call the sync layer skips unless the flag is on.
 */

export const KIT_API_BASE = "https://api.kit.com/v4";

export class KitHttpError extends Error {
  constructor(message, { status = 0, timeout = false } = {}) {
    super(message);
    this.name = "KitHttpError";
    this.status = status;
    this.timeout = timeout;
  }
}

function limiter(minIntervalMs) {
  let nextAt = 0;
  return async function wait() {
    const gap = Number(minIntervalMs) || 0;
    if (gap <= 0) return;
    const now = Date.now();
    const start = Math.max(now, nextAt);
    nextAt = start + gap;
    const delay = start - now;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  };
}

export function createKitClient({
  apiKey = process.env.KIT_API_KEY,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  minIntervalMs = 0,
} = {}) {
  const wait = limiter(minIntervalMs);
  let tagCache = null;

  async function request(method, path, body) {
    await wait();
    const pathname = path.split("?")[0];
    const headers = {
      Accept: "application/json",
      "X-Kit-Api-Key": apiKey,
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    init.signal = controller.signal;
    try {
      const response = await fetchImpl(`${KIT_API_BASE}${path}`, init);
      const text = await response.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      if (!response.ok) {
        throw new KitHttpError(`Kit ${method} ${pathname} failed (${response.status})`, {
          status: response.status,
        });
      }
      return data;
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new KitHttpError(`Kit ${method} ${pathname} timed out`, {
          timeout: true,
        });
      }
      if (error instanceof KitHttpError) throw error;
      throw new KitHttpError(`Kit ${method} ${pathname} failed`, { status: 0 });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    resetTagCache() {
      tagCache = null;
    },

    async listTagsByName() {
      if (tagCache) return tagCache;
      const map = new Map();
      let after = "";
      for (let page = 0; page < 20; page += 1) {
        const qs = new URLSearchParams({ per_page: "1000" });
        if (after) qs.set("after", after);
        const data = await request("GET", `/tags?${qs}`);
        for (const tag of data?.tags || []) {
          const name = String(tag?.name || "").trim().toLowerCase();
          if (name) map.set(name, Number(tag.id));
        }
        if (!data?.pagination?.has_next_page) break;
        after = data.pagination.end_cursor || "";
        if (!after) break;
      }
      tagCache = map;
      return map;
    },

    async findSubscriberByEmail(email) {
      const qs = new URLSearchParams({
        email_address: email,
        per_page: "100",
      });
      const data = await request("GET", `/subscribers?${qs}`);
      const wanted = String(email || "").trim().toLowerCase();
      const rows = data?.subscribers || [];
      return (
        rows.find(
          (row) => String(row?.email_address || "").trim().toLowerCase() === wanted
        ) || null
      );
    },

    async upsertSubscriber({ email, firstName, fields }) {
      const data = await request("POST", "/subscribers", {
        email_address: email,
        first_name: firstName || null,
        fields,
      });
      return data?.subscriber || null;
    },

    async updateSubscriber(id, { email, firstName, fields }) {
      const data = await request("PUT", `/subscribers/${id}`, {
        email_address: email,
        first_name: firstName || null,
        fields,
      });
      return data?.subscriber || null;
    },

    async unsubscribeSubscriber(id) {
      await request("POST", `/subscribers/${id}/unsubscribe`);
    },

    async listSubscriberTagIds(id) {
      const data = await request("GET", `/subscribers/${id}/tags`);
      return new Set((data?.tags || []).map((tag) => Number(tag.id)));
    },

    async tagSubscriber(tagId, subscriberId) {
      await request("POST", `/tags/${tagId}/subscribers/${subscriberId}`);
    },

    // Kit v4 remove tag from subscriber:
    // DELETE /v4/tags/{tag_id}/subscribers/{id}
    async removeTagFromSubscriber(tagId, subscriberId) {
      try {
        await request("DELETE", `/tags/${tagId}/subscribers/${subscriberId}`);
      } catch (error) {
        if (error?.status === 404) return;
        throw error;
      }
    },

    untagSubscriber(tagId, subscriberId) {
      return this.removeTagFromSubscriber(tagId, subscriberId);
    },

    async enrollSequence(sequenceId, subscriberId) {
      await request(
        "POST",
        `/sequences/${sequenceId}/subscribers/${subscriberId}`,
        {}
      );
    },
  };
}
