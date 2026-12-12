import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { mountTripPlanner } from '../api/trips.routes.js';
import { parseApproval } from '../scripts/approve-trip-lodging.js';
import { importChaseCommissions } from '../scripts/import-chase-commissions.js';
import { CLICK_ID, mintAffiliateAction } from '../services/trips/chase/affiliate.js';
import { memoryHttp } from './helpers/memoryHttp.js';

const time = Date.parse('2026-12-11T12:00:00Z');
const env = {
  TRIP_PLANNER_ENABLED: 'true', CHASE_ENGINE_ENABLED: 'true', CHASE_AFFILIATE_LIVE: 'true',
  LODGING_LINKS_LIVE: 'true', CHASE_AFFILIATE_SIGNING_KEY: 'f'.repeat(64),
  CHASE_AFFILIATE_ENVIRONMENT: 'synthetic',
};
const headers = {
  'Sec-Fetch-User': '?1', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Site': 'same-origin',
};
const approval = {
  offerId: 'e'.repeat(32), kind: 'lodging', scope: 'chase', source: 'approved', status: 'approved',
  partner: 'synthetic-partner', network: 'synthetic-network', placement: 'review', market: 'synthetic-market',
  environment: 'synthetic', revision: 1, evidence: 'Synthetic evidence',
  approvedAt: new Date(time - 1000), expiresAt: new Date(time + 600_000),
  redirectAllowed: true, url: 'https://partner.example.test/offer?keep=a%20b',
  allowedHosts: ['partner.example.test'], subIdMode: 'query', subIdField: 'click_ref', retentionDays: 30,
};
const mint = (row = approval, overrides = {}) => mintAffiliateAction(row, {
  env, placement: row.placement, market: row.market, now: () => time, ...overrides,
});
const action = mint();

function harness({ row = approval, environment = env, now = () => time, failWrite = false } = {}) {
  const clicks = [];
  const lookups = [];
  const app = express();
  mountTripPlanner(app, environment, { now, affiliateStore: {
    async findApproval(id, lodging) {
      lookups.push({ id, lodging });
      return row;
    },
    async recordClick(click) {
      if (failWrite) throw new Error('Synthetic unavailable storage');
      clicks.push(click);
    },
  } });
  const request = memoryHttp(app);
  return { clicks, lookups, request: (handle = action, options = {}) =>
    request(`/api/trips/chase/out/${handle}`, { headers, ...options }) };
}

test('deliberate Chase navigation records distinct opaque clicks and uses only the approved destination', async () => {
  assert.ok(action);
  const app = harness();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await app.request(`${action}?url=https://unapproved.example.test/`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    const click = app.clicks[attempt];
    assert.match(click.clickId, CLICK_ID);
    assert.equal(res.headers.get('location'), `${approval.url}&click_ref=${click.clickId}`);
    assert.deepEqual(Object.keys(click).sort(), ['clickId', 'clickedAt', 'expiresAt', 'network', 'offerId',
      'partner', 'placement', 'reconciliation']);
  }
  assert.notEqual(app.clicks[0].clickId, app.clicks[1].clickId);
  assert.equal(app.lookups[0].lodging, true);
});

test('permitted aggregate offer keeps exact minted URL without a sub-ID and uses its own gate', async () => {
  const row = { ...approval, kind: 'gear', subIdMode: 'aggregate', subIdField: undefined };
  const environment = { ...env, LODGING_LINKS_LIVE: 'false' };
  const app = harness({ row, environment });
  const res = await app.request(mint(row, { env: environment }));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), row.url);
  assert.equal(app.clicks[0].reconciliation, 'aggregate');
  assert.equal(app.lookups[0].lodging, false);
});

test('disabled or missing affiliate, lodging, Chase or planner gates return 404 before approval lookup', async () => {
  for (const key of ['TRIP_PLANNER_ENABLED', 'CHASE_ENGINE_ENABLED', 'CHASE_AFFILIATE_LIVE', 'LODGING_LINKS_LIVE']) {
    for (const value of [undefined, 'false']) {
      const app = harness({ environment: { ...env, [key]: value } });
      assert.equal((await app.request()).status, 404, key);
      assert.deepEqual(app.lookups, []);
    }
  }
});

test('revoked, stale, revised, wrong-scope and fixture approvals fail closed at redemption', async () => {
  for (const changes of [
    { revokedAt: new Date(time) }, { status: 'revoked' }, { expiresAt: new Date(time) }, { revision: 2 },
    { approvedAt: new Date(time + 1000) }, { source: 'fixture' }, { source: 'seed' }, { source: undefined },
    { scope: 'legacy' }, { environment: 'elsewhere' }, { redirectAllowed: false }, { placement: 'another' },
    { market: 'elsewhere' }, { subIdField: 'other_field' },
  ]) {
    const app = harness({ row: { ...approval, ...changes } });
    const res = await app.request();
    assert.equal(res.status, 404, JSON.stringify(changes));
    assert.equal(res.headers.get('location'), null);
    assert.deepEqual(app.clicks, []);
  }
  assert.equal(mint(approval, { placement: 'elsewhere' }), null);
  assert.equal(mint(approval, { market: 'elsewhere' }), null);
});

test('unsafe destinations fail at issuance and redemption', async () => {
  for (const url of [
    'https://evil.example.test/', 'https://partner.example.test.evil.example.test/',
    'https://partner.example.test@evil.example.test/', 'https://evil.example.test@partner.example.test/',
    'https://partner.example.test:443/offer', 'https://partner.example.test./offer',
    '//partner.example.test/offer', 'http://partner.example.test/offer', 'javascript:alert(1)',
    'https:/\\partner.example.test/offer', 'https://partner.example.test/%2f%2fevil.example.test/',
    'https://partner.example.test/offer?redirect=https%3A%2F%2Fevil.example.test',
    'https://partner.example.test/offer?click_ref=preselected',
  ]) {
    const row = { ...approval, url };
    assert.equal(mint(row), null, url);
    const app = harness({ row });
    assert.equal((await app.request()).status, 404, url);
    assert.deepEqual(app.clicks, []);
  }
});

test('expired, tampered, cross-environment and passive requests cannot record a click', async () => {
  const app = harness();
  const tampered = action.slice(0, -1) + (action.endsWith('0') ? '1' : '0');
  for (const [handle, options] of [
    [tampered], ['garbage'], [action, { headers: {} }],
    [action, { headers: { ...headers, 'Sec-Purpose': 'prefetch' } }],
    [action, { headers: { ...headers, 'Sec-Fetch-Dest': 'image' } }],
    [action, { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } }],
  ]) {
    assert.equal((await app.request(handle, options)).status, 404);
  }
  assert.deepEqual(app.lookups, []);
  assert.equal((await harness({ now: () => time + 300_000 }).request()).status, 404);
  const cross = harness({ environment: { ...env, CHASE_AFFILIATE_ENVIRONMENT: 'elsewhere' } });
  assert.equal((await cross.request()).status, 404);
  assert.deepEqual(cross.lookups, []);
  assert.equal((await harness({ failWrite: true }).request()).status, 404);
});

test('offline lodging approval validates scoped metadata without connecting', () => {
  const { partner, network, placement, market, environment, revision, evidence, expiresAt,
    redirectAllowed, url, allowedHosts, subIdMode, subIdField, retentionDays } = approval;
  const metadata = { partner, network, placement, market, environment, revision, evidence, expiresAt,
    redirectAllowed, url, allowedHosts, subIdMode, subIdField, retentionDays };
  const args = ['--resort', 'snowbird', '--approved-by', 'local approver', '--chase-approval', 'approval.json'];
  const parse = (fields) => parseApproval(args, { now: () => time, read: () => JSON.stringify(fields) });
  const result = parse(metadata);
  assert.equal(result.apply, undefined);
  assert.equal(result.chase.scope, 'chase');
  assert.equal(result.chase.kind, 'lodging');
  assert.equal(result.chase.url, approval.url);
  assert.throws(() => parse({ ...metadata, expiresAt: new Date(time) }), /expired/);
  assert.throws(() => parse({ ...metadata, source: 'fixture' }), /Invalid/);
});

const header = 'partner,network,event_id,order_id,sub_id,currency,status,amount_minor';
const prefix = 'synthetic-partner,synthetic-network';
const subId = `pa2_${'a'.repeat(26)}`;
const report = (...rows) => [header, ...rows].join('\r\n');
const sale = `${prefix},sale-1,order-1,${subId},USD,completed,1200`;
const reversal = `${prefix},refund-1,order-1,${subId},USD,reversed,500`;
const untracked = `${prefix},sale-2,order-2,,EUR,paid,900`;

test('commission dry run validates, dedupes and nets reversals by currency without storage', async () => {
  const summary = await importChaseCommissions(report(sale, sale, reversal, untracked), { store: null });
  assert.deepEqual(summary, { dryRun: true, rows: 3, inserted: 0, duplicates: 1, missingSubId: 1,
    unmatchedSubId: 0, totals: {
      USD: { pending: 0, completed: 1200, reversed: -500, paid: 0, net: 700 },
      EUR: { pending: 0, completed: 0, reversed: 0, paid: 900, net: 900 },
    } });
  await assert.rejects(importChaseCommissions(report(sale, sale.replace('1200', '400'))), /Conflicting/);
  await assert.rejects(importChaseCommissions(report(sale.replace(subId, 'not-a-sub-id'))), /Invalid/);
  await assert.rejects(importChaseCommissions(report(sale + '"')), /Malformed/);
});

test('commission apply is idempotent and quarantines missing and unmatched sub-IDs', async () => {
  const rows = new Map();
  const store = {
    async findClick(id, partner, network, now) {
      assert.equal(now, time);
      return id === subId && partner === approval.partner && network === approval.network;
    },
    async recordCommission(row) {
      if (rows.has(row.id)) return false;
      rows.set(row.id, row);
      return true;
    },
  };
  const unmatched = sale.replace(subId, `pa2_${'b'.repeat(26)}`).replace('sale-1', 'sale-3');
  const fallback = sale.replace('sale-1,order-1', ',');
  const csv = report(sale, reversal, untracked, unmatched, fallback, fallback);
  const first = await importChaseCommissions(csv, { apply: true, store, now: () => time });
  const second = await importChaseCommissions(csv, { apply: true, store, now: () => time });
  assert.equal(first.inserted, 5);
  assert.equal(first.unmatchedSubId, 1);
  assert.equal(second.inserted, 0);
  assert.equal(second.duplicates, 6);
  assert.deepEqual([...rows.values()].map((row) => [row.attribution, row.clickId]), [
    ['attributed', subId], ['attributed', subId], ['missing_sub_id', undefined],
    ['unmatched_sub_id', undefined], ['attributed', subId],
  ]);
});
