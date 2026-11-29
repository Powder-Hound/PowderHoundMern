/** NRCS AWDB REST v1. Public, no key. Same request the accuracy collector uses. */
export const AWDB_DATA_URL =
  "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data";

export const AWDB_USER_AGENT = "PowAlert-internal-accuracy/1.0 (colin@powalert.com)";

export function buildAwdbUrl({ triplets, begin, end }) {
  const query = [
    `stationTriplets=${triplets.join(",")}`,
    "elements=SNWD,WTEQ",
    "duration=DAILY",
    `beginDate=${begin}`,
    `endDate=${end}`,
  ].join("&");
  return `${AWDB_DATA_URL}?${query}`;
}

export async function fetchAwdbPayload(url, {
  fetchImpl = fetch,
  timeoutMs = 120000,
} = {}) {
  const response = await fetchImpl(url, {
    headers: {
      "User-Agent": AWDB_USER_AGENT,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`AWDB request failed (${response.status})`);
  }
  return response.json();
}
