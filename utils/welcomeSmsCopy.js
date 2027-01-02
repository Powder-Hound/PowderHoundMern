/**
 * Approved PowAlert welcome / nudge / catch-up copy.
 * Plain ASCII, straight apostrophes, GSM-7. Every body keeps the STOP line.
 */

export const WELCOME_GO_URL = "powalert.com/go";

export const WELCOME_VCARD_BRANCH_A =
  "Welcome to PowAlert. Save the contact card so storm alerts show up as PowAlert instead of a random number. We'll stay quiet until a storm hits your stick. Update hills anytime at powalert.com/go (Reply STOP to opt out)";

export const WELCOME_VCARD_BRANCH_B =
  "Welcome to PowAlert. Save the contact card so storm alerts show up as PowAlert instead of a random number. Then pick your hills and set your stick at powalert.com/go so we know what to watch. (Reply STOP to opt out)";

export const ZERO_RESORT_NUDGE_COPY =
  "PowAlert here. You signed up for storm alerts, except you haven't picked a hill yet. Right now we're watching zero mountains for you and nailing it. Pick your resorts and set your stick at powalert.com/go (Reply STOP to opt out)";

export const CATCHUP_CONTACT_CARD_COPY =
  "PowAlert here. Tap the contact card and save us to your phone so storm alerts show up as PowAlert instead of a random number you ignore with the rest of your spam texts. (Reply STOP to opt out)";

/** Existing users with phone alerts on and zero resorts picked. */
export const EXISTING_ZERO_RESORT_COPY =
  "PowAlert: You're signed up, but you haven't picked a mountain yet, so we can't text you when a storm shows up. Pick yours in 30 seconds: powalert.com/settings?section=hills Reply STOP to opt out.";

export const DEFAULT_VCARD_URL = "https://powalert.com/powalert.vcf";

export function vcardMediaUrl(env = process.env) {
  const url = String(env?.POWALERT_VCARD_URL || DEFAULT_VCARD_URL).trim();
  return url || DEFAULT_VCARD_URL;
}

export function welcomeVcardCopy(resortCount) {
  return Number(resortCount) >= 1 ? WELCOME_VCARD_BRANCH_A : WELCOME_VCARD_BRANCH_B;
}
