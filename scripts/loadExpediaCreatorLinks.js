/* global process */
/**
 * Load Expedia Creator affiliate links into the expediaLinks collection.
 *
 * Default is a dry-run. It reads the checked-in snapshot and prints the
 * planned diff. It does not open a database and it does not request any
 * affiliate URL.
 *
 *   node scripts/loadExpediaCreatorLinks.js
 *   node scripts/loadExpediaCreatorLinks.js --source db
 *   node scripts/loadExpediaCreatorLinks.js --write
 *
 * --source db is read-only. --write is the only flag that changes MongoDB
 * (MONGODB_URI). Resorts that are not in the CSV and not part of a named
 * repair are left as they are.
 *
 * data/test.expediaLinks_new.json stays the pre-change export so this dry-run
 * can show the diff. The resort seeder does not load that file.
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CRYSTAL_MI_RESORT_ID,
  CRYSTAL_WA_LINK,
  CRYSTAL_WA_RESORT_ID,
  parseCreatorLinksCsv,
  planExpediaLinkMigration,
} from "../utils/expediaAffiliateLinks.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const defaultCsv = join(root, "data", "expedia-creator-links-top40.csv");
const defaultSnapshot = join(root, "data", "test.expediaLinks_new.json");

function parseArgs(argv) {
  const args = {
    write: false,
    source: "snapshot",
    sourceExplicit: false,
    csv: defaultCsv,
    snapshot: defaultSnapshot,
    help: false,
  };
  let sawDryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--write") args.write = true;
    else if (token === "--dry-run") sawDryRun = true;
    else if (token === "--source") {
      args.source = argv[i + 1];
      args.sourceExplicit = true;
      i += 1;
    } else if (token.startsWith("--source=")) {
      args.source = token.slice("--source=".length);
      args.sourceExplicit = true;
    }
    else if (token === "--csv") {
      args.csv = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--csv=")) args.csv = token.slice("--csv=".length);
    else if (token === "--snapshot") {
      args.snapshot = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--snapshot=")) {
      args.snapshot = token.slice("--snapshot=".length);
    } else {
      throw new Error(`Unknown argument ${token}`);
    }
  }
  if (args.write && sawDryRun) {
    throw new Error("Pass only one of --write or --dry-run");
  }
  if (args.write && args.sourceExplicit && args.source !== "db") {
    throw new Error("--write reads and updates MongoDB. Use --write or --source db --write.");
  }
  if (args.write) args.source = "db";
  if (args.source !== "snapshot" && args.source !== "db") {
    throw new Error("--source must be snapshot or db");
  }
  return args;
}

function printHelp() {
  console.log(`Usage:
  node scripts/loadExpediaCreatorLinks.js [--dry-run] [--source snapshot|db] [--csv path] [--snapshot path]
  node scripts/loadExpediaCreatorLinks.js --write

Default is --dry-run against data/test.expediaLinks_new.json.
--source db reads expediaLinks and prints the diff. It does not write.
--write applies that diff to MONGODB_URI. Affiliate URLs are never requested.`);
}

function printPlan(plan, mode, sourceLabel) {
  const { summary } = plan;
  console.log(`mode: ${mode}`);
  console.log(`source: ${sourceLabel}`);
  console.log("affiliate URLs are not requested");
  console.log(`docs in: ${summary.docsIn}`);
  console.log(`rows changed: ${summary.rowsChanged}`);
  console.log(`rows removed: ${summary.rowsRemoved}`);
  console.log(`rows unchanged: ${summary.rowsUnchanged}`);
  console.log(`rows inserted: ${summary.rowsInserted}`);
  for (const change of plan.changes) {
    const from = change.from.join(" | ") || "(none)";
    console.log(
      `CHANGE ${change.resortId} ${change.docId} ${change.resortName} ${from} -> ${change.to}`
    );
  }
  for (const removal of plan.removals) {
    console.log(
      `REMOVE ${removal.resortId} ${removal.docId} ${removal.links.join(" | ") || "(none)"} ${removal.reason}`
    );
  }
  for (const insert of plan.inserts) {
    console.log(`INSERT ${insert.resortId} ${insert.resortName} ${insert.to}`);
  }
  for (const flag of plan.flags) {
    console.log(`FLAG ${flag.resortId} ${flag.docId} ${flag.link} ${flag.reason}`);
  }
}

async function loadSnapshot(snapshotPath) {
  const text = await readFile(snapshotPath, "utf8");
  const docs = JSON.parse(text);
  if (!Array.isArray(docs)) throw new Error("Snapshot is not a JSON array");
  return docs;
}

function normalizeDbDoc(doc) {
  return {
    _id: { $oid: String(doc._id) },
    resortId: { $oid: String(doc.resortId) },
    links: Array.isArray(doc.links) ? doc.links.map((link) => String(link)) : [],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    __v: doc.__v,
  };
}

async function withDb(fn) {
  let uri = process.env.MONGODB_URI;
  if (!uri) {
    try {
      const dotenv = (await import("dotenv")).default;
      dotenv.config();
    } catch (error) {
      if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    }
    uri = process.env.MONGODB_URI;
  }
  if (!uri) {
    throw new Error("MONGODB_URI is not set. Refusing to open a database connection.");
  }
  const mongoose = (await import("mongoose")).default;
  await mongoose.connect(uri);
  try {
    return await fn(mongoose);
  } finally {
    await mongoose.disconnect();
  }
}

async function loadFromDb() {
  return withDb(async (mongoose) => {
    const rows = await mongoose.connection.collection("expediaLinks").find({}).toArray();
    return rows.map(normalizeDbDoc);
  });
}

async function applyToDb(plan) {
  await withDb(async (mongoose) => {
    const col = mongoose.connection.collection("expediaLinks");
    const { ObjectId } = mongoose.Types;
    for (const removal of plan.removals) {
      await col.deleteOne({ _id: new ObjectId(removal.docId) });
    }
    const now = new Date();
    for (const change of plan.changes) {
      if (change.to === CRYSTAL_WA_LINK && change.resortId !== CRYSTAL_WA_RESORT_ID) {
        throw new Error(`Refusing to write the Enumclaw link onto ${change.resortId}`);
      }
      if (change.resortId === CRYSTAL_MI_RESORT_ID) {
        throw new Error("Refusing to write a link onto Michigan Crystal Mountain");
      }
      await col.updateOne(
        { _id: new ObjectId(change.docId) },
        { $set: { links: [change.to], updatedAt: now } }
      );
    }
    for (const insert of plan.inserts) {
      if (insert.to === CRYSTAL_WA_LINK && insert.resortId !== CRYSTAL_WA_RESORT_ID) {
        throw new Error(`Refusing to insert the Enumclaw link onto ${insert.resortId}`);
      }
      if (insert.resortId === CRYSTAL_MI_RESORT_ID) {
        throw new Error("Refusing to insert a link for Michigan Crystal Mountain");
      }
      await col.insertOne({
        resortId: new ObjectId(insert.resortId),
        links: [insert.to],
        createdAt: now,
        updatedAt: now,
      });
    }
  });
}

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }
  const csvText = await readFile(args.csv, "utf8");
  const assignments = parseCreatorLinksCsv(csvText);
  const docs =
    args.source === "db" ? await loadFromDb() : await loadSnapshot(args.snapshot);
  const plan = planExpediaLinkMigration(docs, assignments);
  const mode = args.write ? "write" : "dry-run";
  const sourceLabel = args.source === "db" ? "mongodb expediaLinks" : args.snapshot;
  printPlan(plan, mode, sourceLabel);
  if (!args.write) {
    console.log("Dry-run only. No database write.");
    if (args.source === "snapshot") {
      console.log("Preview the live collection with --source db, then apply with --write.");
    } else {
      console.log("Re-run with --write to apply this diff.");
    }
    return 0;
  }
  console.log(
    `Applying ${plan.summary.rowsChanged} updates, ${plan.summary.rowsRemoved} deletes, ${plan.summary.rowsInserted} inserts.`
  );
  await applyToDb(plan);
  console.log(
    `Write finished. changed=${plan.summary.rowsChanged} removed=${plan.summary.rowsRemoved} inserted=${plan.summary.rowsInserted}`
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error) => {
      console.error(error.message || error);
      process.exit(1);
    });
}
