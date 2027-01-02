const REQUIRED_FIELDS = [
  "fullName",
  "streetAddress",
  "city",
  "state",
  "postalCode",
  "country",
];

const OPTIONAL_FIELDS = ["aptUnit", "homeResort", "socialHandle"];
const ATTRIBUTION_FIELDS = ["utm_source", "utm_medium", "utm_campaign"];

function trimmedString(value) {
  if (typeof value !== "string") return null;
  return value.trim();
}

function optionalString(value) {
  if (value == null) return "";
  if (typeof value !== "string") return null;
  return value.trim();
}

/**
 * Validate and normalize POST /api/sticker-requests body.
 * userId is never taken from the client.
 */
export function parseStickerRequestBody(body = {}) {
  const fields = {};

  for (const key of REQUIRED_FIELDS) {
    const value = trimmedString(body[key]);
    if (!value) {
      return {
        ok: false,
        message: `${key} is required`,
      };
    }
    fields[key] = value;
  }

  for (const key of OPTIONAL_FIELDS) {
    const value = optionalString(body[key]);
    if (value == null) {
      return {
        ok: false,
        message: `${key} must be a string`,
      };
    }
    fields[key] = value;
  }

  for (const key of ATTRIBUTION_FIELDS) {
    const value = optionalString(body[key]);
    if (value == null) {
      return {
        ok: false,
        message: `${key} must be a string`,
      };
    }
    fields[key] = value;
  }

  const source = optionalString(body.source);
  if (source == null) {
    return {
      ok: false,
      message: "source must be a string",
    };
  }
  fields.source = source || "pole_sticker";

  return { ok: true, fields };
}

export const OPEN_STICKER_REQUEST_MESSAGE =
  "You already have an open sticker request.";
