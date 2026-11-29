import crypto from "node:crypto";

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

export function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function amzTimestamp(now = new Date()) {
  return now.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function signingKey(secret, dateStamp, region, service) {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

/**
 * Header SigV4. `headers` values are signed; names are lowercased.
 * `payload` is a Buffer or string hashed into x-amz-content-sha256 when
 * payloadHash is omitted.
 */
export function signAwsV4({
  method,
  canonicalUri,
  query = "",
  headers,
  payloadHash,
  accessKeyId,
  secretAccessKey,
  region,
  service = "s3",
  amzDate,
}) {
  const normalized = {};
  for (const [name, value] of Object.entries(headers)) {
    normalized[name.toLowerCase()] = String(value).trim().replace(/\s+/g, " ");
  }
  const names = Object.keys(normalized).sort();
  const canonicalHeaders =
    names.map((name) => `${name}:${normalized[name]}`).join("\n") + "\n";
  const signedHeaders = names.join(";");
  const canonicalRequest = `${method}\n${canonicalUri}\n${query}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const signature = crypto
    .createHmac("sha256", signingKey(secretAccessKey, dateStamp, region, service))
    .update(stringToSign)
    .digest("hex");
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},` +
    `SignedHeaders=${signedHeaders},Signature=${signature}`;
  return {
    canonicalRequest,
    canonicalRequestHash: sha256Hex(canonicalRequest),
    stringToSign,
    signature,
    authorization,
  };
}

export function resolveS3PutTarget({ bucket, key, region, endpoint }) {
  const encodedKey = key
    .split("/")
    .filter((part) => part.length > 0)
    .map(awsEncode)
    .join("/");

  if (endpoint) {
    const base = new URL(endpoint);
    const prefix = base.pathname.replace(/\/+$/, "");
    const canonicalUri = `${prefix}/${awsEncode(bucket)}/${encodedKey}`;
    return {
      url: `${base.protocol}//${base.host}${canonicalUri}`,
      host: base.host,
      canonicalUri,
    };
  }

  const host =
    region === "us-east-1"
      ? `${bucket}.s3.amazonaws.com`
      : `${bucket}.s3.${region}.amazonaws.com`;
  const canonicalUri = `/${encodedKey}`;
  return {
    url: `https://${host}${canonicalUri}`,
    host,
    canonicalUri,
  };
}

export function signS3Put({
  bucket,
  key,
  body,
  region,
  endpoint,
  accessKeyId,
  secretAccessKey,
  contentType = "application/gzip",
  now = new Date(),
}) {
  const target = resolveS3PutTarget({ bucket, key, region, endpoint });
  const payloadHash = sha256Hex(body);
  const stamp = amzTimestamp(now);
  const headers = {
    host: target.host,
    "content-type": contentType,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": stamp,
  };
  const signed = signAwsV4({
    method: "PUT",
    canonicalUri: target.canonicalUri,
    headers,
    payloadHash,
    accessKeyId,
    secretAccessKey,
    region,
    amzDate: stamp,
  });
  return {
    url: target.url,
    headers: {
      Host: target.host,
      "Content-Type": contentType,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": stamp,
      Authorization: signed.authorization,
    },
    signature: signed.signature,
  };
}

export async function putS3Object({
  bucket,
  key,
  body,
  region,
  endpoint,
  accessKeyId,
  secretAccessKey,
  contentType,
  now,
  fetchImpl = globalThis.fetch,
}) {
  const signed = signS3Put({
    bucket,
    key,
    body,
    region,
    endpoint,
    accessKeyId,
    secretAccessKey,
    contentType,
    now,
  });
  const response = await fetchImpl(signed.url, {
    method: "PUT",
    headers: signed.headers,
    body,
  });
  if (!response.ok) {
    throw new Error(`Archive export upload failed with status ${response.status}`);
  }
  return { url: signed.url, status: response.status };
}
