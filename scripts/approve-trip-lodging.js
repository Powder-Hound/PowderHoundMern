import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { TripLodgingLink } from '../models/tripLodgingLink.model.js';
import { isCreatorUrl, lodgingSeed } from '../services/trips/lodging.js';

import { AFFILIATE_KEY, approvalDestination } from '../services/trips/chase/affiliate.js';

export const isLocalMongoUri = (uri) =>
  /^mongodb:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/[A-Za-z0-9_-]+$/.test(uri ?? '');

export function parseApproval(args, { now = Date.now, read = readFileSync } = {}) {
  const { values } = parseArgs({ args, options: {
    apply: { type: 'boolean' },
    'chase-approval': { type: 'string' },
    uri: { type: 'string' },
    resort: { type: 'string' },
    url: { type: 'string' },
    'approved-by': { type: 'string' },
  } });
  const { apply, uri, resort, url, 'approved-by': approvedBy, 'chase-approval': file } = values;
  if (!lodgingSeed.some((row) => row.resortSlug === resort) || !approvedBy?.trim()) {
    throw new Error('Provide a catalog --resort and --approved-by.');
  }
  if (!apply && uri) throw new Error('A Mongo URI requires explicit --apply.');
  if (apply && !isLocalMongoUri(uri)) {
    throw new Error('Provide a local Mongo URI with a database name via --uri.');
  }
  if (!file) {
    if (!isCreatorUrl(url)) throw new Error('Provide an Expedia Creator --url.');
    return { apply, uri, resort, url, approvedBy: approvedBy.trim() };
  }
  if (url) throw new Error('Put the Chase destination in the approval file.');
  let fields;
  try {
    fields = JSON.parse(read(file, 'utf8'));
  } catch {
    throw new Error('Could not read Chase approval JSON.');
  }
  const keys = new Set(['partner', 'network', 'placement', 'market', 'environment', 'revision', 'evidence',
    'expiresAt', 'redirectAllowed', 'url', 'allowedHosts', 'subIdMode', 'subIdField', 'retentionDays']);
  if (!fields || Array.isArray(fields) || typeof fields !== 'object' ||
      Object.keys(fields).some((key) => !keys.has(key)) ||
      typeof fields.environment !== 'string' || !AFFILIATE_KEY.test(fields.environment) ||
      typeof fields.expiresAt !== 'string' || !Array.isArray(fields.allowedHosts) ||
      fields.allowedHosts.length > 20 ||
      fields.allowedHosts.some((host) => typeof host !== 'string' || !/^[a-z0-9.-]+$/.test(host))) {
    throw new Error('Invalid Chase approval metadata.');
  }
  const time = now();
  const chase = { ...fields, scope: 'chase', kind: 'lodging', source: 'approved', status: 'approved',
    offerId: randomBytes(16).toString('hex'), approvedAt: new Date(time), approvedBy: approvedBy.trim() };
  if (!approvalDestination(chase, { kind: 'lodging', environment: fields.environment, now: time })) {
    throw new Error('Chase destination or approval policy is invalid or expired.');
  }
  return { apply, uri, resort, chase };
}

async function main() {
  try {
    const { apply, uri, resort, url, approvedBy, chase } = parseApproval(process.argv.slice(2));
    if (!apply) {
      console.log(`Dry run. Valid approval for ${resort}. No database connection opened.`);
    } else {
      await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
      await TripLodgingLink.createIndexes();
      if (chase) {
        await TripLodgingLink.updateOne({ resortSlug: resort,
          $or: [{ chase: { $exists: false } }, { 'chase.revision': { $lt: chase.revision } }],
        }, { $set: { chase } }, { upsert: true, runValidators: true });
      } else {
        await TripLodgingLink.updateOne({ resortSlug: resort }, {
          $set: { url, brand: 'Expedia', status: 'approved', approvedAt: new Date(), approvedBy },
        }, { upsert: true, runValidators: true });
      }
      console.log(`Approved ${chase ? 'Chase' : 'planner'} lodging link for ${resort}.`);
    }
  } catch (error) {
    console.error(error.code === 11000 ? 'Approval revision must increase for an existing resort approval.' :
      error instanceof mongoose.Error || error.name === 'MongoServerError' ? 'Mongo operation failed.' : error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
