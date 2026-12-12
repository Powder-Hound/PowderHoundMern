import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { chaseAffiliateStore } from '../models/chaseAffiliate.model.js';
import { AFFILIATE_KEY, CLICK_ID } from '../services/trips/chase/affiliate.js';
import { isLocalMongoUri } from './approve-trip-lodging.js';

const HEADER = 'partner,network,event_id,order_id,sub_id,currency,status,amount_minor';
const MAX_BYTES = 4 * 1024 * 1024;
const STATUSES = ['pending', 'completed', 'reversed', 'paid'];
const TRANSACTION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function* csvRows(csv) {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r?\n|$)/y;
  let row = [];
  while (field.lastIndex < csv.length) {
    const match = field.exec(csv);
    if (!match) throw new Error('Malformed CSV.');
    const [, quoted, unquoted, delimiter] = match;
    row.push(quoted === undefined ? unquoted : quoted.replaceAll('""', '"'));
    if (row.length > 8) throw new Error('Unexpected commission columns.');
    if (delimiter !== ',') {
      yield row;
      row = [];
    }
  }
  if (row.length) yield [...row, ''];
}

export async function importChaseCommissions(csv, {
  apply = false, store = chaseAffiliateStore, now = Date.now,
} = {}) {
  if (typeof csv !== 'string' || Buffer.byteLength(csv) > MAX_BYTES) throw new Error('Report exceeds the size limit.');
  const rows = csvRows(csv.replace(/^\uFEFF/, ''));
  const header = rows.next().value;
  if (header?.length !== 8 || header.join(',') !== HEADER) throw new Error('Unexpected commission CSV header.');

  const events = new Map();
  let duplicates = 0;
  let line = 1;
  for (const row of rows) {
    line += 1;
    const [partner, network, eventId, orderId, subId, currency, status, rawAmount] = row;
    const amount = Number(rawAmount);
    if (row.length !== 8 || !AFFILIATE_KEY.test(partner) || !AFFILIATE_KEY.test(network) ||
        (eventId && !TRANSACTION_ID.test(eventId)) || (orderId && !TRANSACTION_ID.test(orderId)) ||
        !(eventId || orderId || subId) || (subId && !CLICK_ID.test(subId)) ||
        !/^[A-Z]{3}$/.test(currency) || !STATUSES.includes(status) ||
        !/^-?\d{1,12}$/.test(rawAmount) || (status !== 'reversed' && amount < 0)) {
      throw new Error(`Invalid commission row ${line}.`);
    }
    const amountMinor = status === 'reversed' ? -Math.abs(amount) : amount;
    const identity = eventId ? ['event', eventId] : orderId ? ['order', orderId, status] : ['click', subId, status];
    const id = digest([partner, network, ...identity]);
    const fingerprint = digest([partner, network, eventId, orderId, subId, currency, status, amountMinor]);
    if (events.has(id)) {
      if (events.get(id).fingerprint !== fingerprint) throw new Error(`Conflicting commission row ${line}.`);
      duplicates += 1;
      continue;
    }
    events.set(id, { id, partner, network, currency, status, amountMinor, subId, fingerprint });
  }

  const totals = new Map();
  let inserted = 0;
  let missingSubId = 0;
  let unmatchedSubId = 0;
  for (const { subId, ...event } of events.values()) {
    if (!subId) missingSubId += 1;
    const currency = totals.get(event.currency) ?? { pending: 0, completed: 0, reversed: 0, paid: 0, net: 0 };
    currency[event.status] += event.amountMinor;
    if (event.status !== 'pending') currency.net += event.amountMinor;
    if (!Number.isSafeInteger(currency[event.status]) || !Number.isSafeInteger(currency.net)) {
      throw new Error('Commission totals exceed the supported range.');
    }
    totals.set(event.currency, currency);
  }
  if (apply) {
    const time = now();
    for (const { subId, ...event } of events.values()) {
      const matched = subId && await store.findClick(subId, event.partner, event.network, time);
      if (subId && !matched) unmatchedSubId += 1;
      const attribution = !subId ? 'missing_sub_id' : matched ? 'attributed' : 'unmatched_sub_id';
      const created = await store.recordCommission({ ...event, attribution, ...(matched && { clickId: subId }) });
      if (created) inserted += 1;
      else duplicates += 1;
    }
  }

  return { dryRun: !apply, rows: events.size, inserted, duplicates, missingSubId, unmatchedSubId,
    totals: Object.fromEntries(totals) };
}

function readReport(file) {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset);
      if (!count) break;
      offset += count;
    }
    if (offset > MAX_BYTES) throw new Error('Report exceeds the size limit.');
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

async function main() {
  try {
    const { values: { file, apply, uri } } = parseArgs({ options: {
      file: { type: 'string' }, apply: { type: 'boolean' }, uri: { type: 'string' },
    } });
    if (!file || (!apply && uri) || (apply && !isLocalMongoUri(uri))) {
      throw new Error('Provide --file. Writes require --apply and a local Mongo --uri.');
    }
    const csv = readReport(file);
    if (apply) await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    console.log(JSON.stringify(await importChaseCommissions(csv, { apply })));
  } catch (error) {
    console.error(error instanceof mongoose.Error || error.name === 'MongoServerError' ? 'Mongo operation failed.' : error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
