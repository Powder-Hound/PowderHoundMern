import { Buffer } from 'node:buffer';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { approvedHttpsDestination } from '../lodging.js';

export const AFFILIATE_ID = /^[a-f0-9]{32}$/;
export const CLICK_ID = /^pa2_[a-z2-7]{26}$/;
export const AFFILIATE_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ACTION = /^(l|o)\.([a-f0-9]{32})\.(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/;
const ACTION_TTL_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

export function affiliateEnabled(env) {
  return env.TRIP_PLANNER_ENABLED === 'true' && env.CHASE_ENGINE_ENABLED === 'true' &&
    env.CHASE_AFFILIATE_LIVE === 'true';
}

function signingConfig(env) {
  const { CHASE_AFFILIATE_SIGNING_KEY: key, CHASE_AFFILIATE_ENVIRONMENT: environment } = env;
  return /^[a-f0-9]{64}$/.test(key ?? '') && AFFILIATE_KEY.test(environment ?? '') ? { key, environment } : null;
}

export function approvalDestination(approval, { kind, environment, now }) {
  if (!approval || approval.scope !== 'chase' || approval.kind !== kind || approval.environment !== environment ||
      approval.status !== 'approved' || approval.revokedAt != null || approval.source !== 'approved' ||
      approval.redirectAllowed !== true || !AFFILIATE_ID.test(approval.offerId ?? '') ||
      ![approval.partner, approval.network, approval.placement, approval.market].every((value) =>
        typeof value === 'string' && AFFILIATE_KEY.test(value)) ||
      !Number.isSafeInteger(approval.revision) || approval.revision < 1 ||
      !Number.isSafeInteger(approval.retentionDays) || approval.retentionDays < 1 || approval.retentionDays > 3650 ||
      typeof approval.evidence !== 'string' || !approval.evidence.trim() || approval.evidence.length > 1024 ||
      !Number.isFinite(Date.parse(approval.approvedAt)) || Date.parse(approval.approvedAt) > now ||
      !(Date.parse(approval.expiresAt) > now)) return null;

  const url = approvedHttpsDestination(approval.url, approval.allowedHosts);
  if (!url) return null;
  if (approval.subIdMode === 'aggregate' && approval.subIdField == null) return url;
  if (approval.subIdMode === 'query' && typeof approval.subIdField === 'string' &&
      /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(approval.subIdField) &&
      ![...url.searchParams.keys()].some((key) => key.toLowerCase() === approval.subIdField.toLowerCase())) {
    const separator = approval.url.includes('?') ? '&' : '?';
    return approvedHttpsDestination(`${approval.url}${separator}${approval.subIdField}=pa2_placeholder`, approval.allowedHosts)
      ? url : null;
  }
  return null;
}

function approvalBinding(approval) {
  const { revision, placement, market, partner, network, url, subIdMode, subIdField, retentionDays } = approval;
  return createHash('sha256').update(JSON.stringify([
    revision, placement, market, partner, network, url, subIdMode, subIdField, retentionDays,
  ])).digest('hex');
}

function sign(payload, { key, environment }) {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(`chase-out-v1.${environment}.${payload}`).digest('hex');
}

function equalDigest(first, second) {
  return timingSafeEqual(Buffer.from(first, 'hex'), Buffer.from(second, 'hex'));
}

// Sign the server-approved offer and its exact placement and market.
export function mintAffiliateAction(approval, { env, placement, market, now = Date.now }) {
  const config = signingConfig(env);
  const time = now();
  const kind = approval?.kind;
  if (!affiliateEnabled(env) || !config || !['lodging', 'gear', 'referral'].includes(kind) ||
      (kind === 'lodging' && env.LODGING_LINKS_LIVE !== 'true') ||
      approval.placement !== placement || approval.market !== market ||
      !approvalDestination(approval, { kind, environment: config.environment, now: time })) return null;

  const expiry = Math.min(time + ACTION_TTL_MS, Date.parse(approval.expiresAt));
  const payload = [kind === 'lodging' ? 'l' : 'o', approval.offerId, expiry, approvalBinding(approval)].join('.');
  return `${payload}.${sign(payload, config)}`;
}

export async function lodgingPlanAction(plan, { env, store, now = Date.now }) {
  if (!affiliateEnabled(env) || env.LODGING_LINKS_LIVE !== 'true' || !signingConfig(env) ||
      plan.fixture || plan.chase.lodgingFit.status === 'unavailable') return null;
  try {
    const approval = await store.findLodgingApproval(plan.resort.slug);
    if (approval?.kind !== 'lodging') return null;
    const action = mintAffiliateAction(approval, { env, placement: approval.placement, market: approval.market, now });
    return action ? { kind: 'lodging', method: 'GET', path: `/api/trips/chase/out/${action}` } : null;
  } catch {
    return null;
  }
}

function randomClickId() {
  // Encode 128 random bits using the RFC 4648 base32 alphabet without padding.
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let value = 0;
  let bits = 0;
  let id = 'pa2_';
  for (const byte of randomBytes(16)) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      id += alphabet[(value >>> bits) & 31];
    }
  }
  return id + alphabet[(value << (5 - bits)) & 31];
}

export async function resolveAffiliateAction(action, { env, store, now = Date.now }) {
  const config = signingConfig(env);
  const match = typeof action === 'string' && ACTION.exec(action);
  if (!affiliateEnabled(env) || !config || !match) return null;
  const [, category, offerId, expiry, binding, signature] = match;
  const lodging = category === 'l';
  if ((lodging && env.LODGING_LINKS_LIVE !== 'true') || Number(expiry) <= now() ||
      !equalDigest(signature, sign(action.slice(0, -65), config))) return null;

  const approval = await store.findApproval(offerId, lodging);
  const time = now();
  const kind = lodging ? 'lodging' : approval?.kind;
  if (!affiliateEnabled(env) || (lodging && env.LODGING_LINKS_LIVE !== 'true') ||
      Number(expiry) <= time || approval?.offerId !== offerId ||
      (!lodging && !['gear', 'referral'].includes(kind)) ||
      !approvalDestination(approval, { kind, environment: config.environment, now: time }) ||
      !equalDigest(binding, approvalBinding(approval))) return null;

  const clickId = randomClickId();
  const location = approval.subIdMode === 'query'
    ? `${approval.url}${approval.url.includes('?') ? '&' : '?'}${approval.subIdField}=${clickId}`
    : approval.url;
  await store.recordClick({
    clickId, offerId, placement: approval.placement, partner: approval.partner, network: approval.network,
    clickedAt: new Date(time), expiresAt: new Date(time + approval.retentionDays * DAY_MS),
    reconciliation: approval.subIdMode === 'query' ? 'joinable' : 'aggregate',
  });
  return affiliateEnabled(env) && (!lodging || env.LODGING_LINKS_LIVE === 'true') &&
    Number(expiry) > now() ? location : null;
}
