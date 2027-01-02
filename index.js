import process from 'node:process';
import dotenv from "dotenv";
import express from "express";
import { mountTripPlanner } from "./api/trips.routes.js";
import cors from "cors";
import morgan from "morgan";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import swaggerUi from "swagger-ui-express";
import swaggerJsDoc from "swagger-jsdoc";
import swaggerOptions from "./swaggerConfig.js";
import { connectDB } from "./config/db.js";
import authRouter from "./api/auth.routes.js";
import userRouter from "./api/user.routes.js";
import resortRouter from "./api/resort.routes.js";
import visualCrossingRouter from "./api/visualCrossing.routes.js";
import notificationRouter from "./api/notification.routes.js";
import expediaLinkRouter from "./api/expediaLink.routes.js";
import adminRouter from "./api/admin.routes.js";
import healthRouter from "./api/health.routes.js";
import archiveRouter from "./api/archive.routes.js";
import dealsRouter from "./api/deals.routes.js";
import statsRouter from "./api/stats.routes.js";
import smsRouter from "./api/sms.routes.js";
import { serveAdminHtml } from "./controllers/admin.controller.js";
import { DEALS_FEED_MAX_BYTES } from "./utils/dealsFeed.js";
import startVisualCrossingCron from "./cron/visualCrossingCron.js";
import startObsArchiveCron from "./cron/obsArchiveCron.js";
import startWelcomeSmsCron from "./cron/welcomeSmsCron.js";
import { errorHandler } from "./middleware/errorMiddleware.js";
import { backfillMissingSticks } from "./utils/stickBackfill.js";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "public");

dotenv.config();

const envOrigin = process.env.ORIGIN;

const corsOptions = {
  "access-control-allow-origins": envOrigin,
  credentials: true,
  optionsSuccessStatus: 200,
};

const port = process.env.PORT || 5050;

const app = express();

// Swagger configuration
const swaggerDocs = swaggerJsDoc(swaggerOptions);

// Middleware
// Render sits behind a proxy. OTP rate limits must key on the visitor IP.
app.set("trust proxy", 1);
app.use(morgan()); // Logs requests to the console
app.use(cors(corsOptions));
// The nightly deals upload can be larger than the default JSON cap.
// Registered before the global parser so this path keeps a 2 MB limit.
app.use("/api/deals/feed", express.json({ limit: DEALS_FEED_MAX_BYTES }));
app.use(express.json());
// Twilio inbound SMS is form-encoded. Limited to this path so JSON routes stay as they are.
app.use("/api/sms", express.urlencoded({ extended: false }));

// Swagger UI
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerDocs));

// Routes
mountTripPlanner(app, process.env);
app.use("/api/auth", authRouter);
app.use("/api/users", userRouter);
app.use("/api/resorts", resortRouter);
app.use("/api/visual-crossing", visualCrossingRouter);
app.use("/api/notifications", notificationRouter);
app.use("/api/expedia-links", expediaLinkRouter);
app.use("/api/admin", adminRouter);
app.use("/api/health", healthRouter);
app.use("/api/archive", archiveRouter);
app.use("/api/deals", dealsRouter);
app.use("/api/internal/stats", statsRouter);
app.use("/api/sms", smsRouter);
app.get("/admin", serveAdminHtml);
app.use("/admin", express.static(publicDir));

// Error Handling Middleware
app.use(errorHandler); // Always include after all routes

// Connect, preserve missing sticks at 12", then listen and schedule crons.
// Alert sending must not see a missing stick as the new 6" default.
async function startServer() {
  await connectDB();
  try {
    await backfillMissingSticks();
  } catch (error) {
    console.error("Stick backfill failed:", error?.message || error);
    process.exit(1);
  }

  app.listen(port, () => {
    console.log(`Server running on port ${port}`);

    // Start Visual Crossing Cron Job
    startVisualCrossingCron();
    // Observation archive stays unscheduled until ENABLE_OBS_ARCHIVE is "true".
    startObsArchiveCron();
    // Welcome MMS and 0-resort nudge stay unscheduled until their flags are "true".
    startWelcomeSmsCron();
  });
}

startServer();
