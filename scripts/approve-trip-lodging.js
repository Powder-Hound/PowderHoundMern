import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { TripLodgingLink } from '../models/tripLodgingLink.model.js';
import { isCreatorUrl, lodgingSeed } from '../services/trips/lodging.js';

export function parseApproval(args) {
  const { values } = parseArgs({ args, options: {
    apply: { type: 'boolean' },
    uri: { type: 'string' },
    resort: { type: 'string' },
    url: { type: 'string' },
    'approved-by': { type: 'string' },
  } });
  const { apply, uri, resort, url, 'approved-by': approvedBy } = values;
  if (!lodgingSeed.some((row) => row.resortSlug === resort) || !isCreatorUrl(url) || !approvedBy?.trim()) {
    throw new Error('Provide --resort, an Expedia Creator --url and --approved-by.');
  }
  if (!apply && uri) throw new Error('A Mongo URI requires explicit --apply.');
  if (apply && !/^mongodb:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/[A-Za-z0-9_-]+$/.test(uri ?? '')) {
    throw new Error('Provide a local Mongo URI with a database name via --uri.');
  }
  return { apply, uri, resort, url, approvedBy: approvedBy.trim() };
}

async function main() {
  try {
    const { apply, uri, resort, url, approvedBy } = parseApproval(process.argv.slice(2));
    if (!apply) {
      console.log(`Dry run. Valid approval for ${resort}. No database connection opened.`);
    } else {
      await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
      await TripLodgingLink.createIndexes();
      await TripLodgingLink.updateOne({ resortSlug: resort }, {
        $set: { url, brand: 'Expedia', status: 'approved', approvedAt: new Date(), approvedBy },
      }, { upsert: true, runValidators: true });
      console.log(`Approved planner lodging link for ${resort}.`);
    }
  } catch (error) {
    console.error(error instanceof mongoose.Error ? 'Mongo operation failed.' : error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
