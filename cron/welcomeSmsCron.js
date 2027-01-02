import cron from "node-cron";
import {
  runWelcomeVcardJob,
  runZeroResortNudgeJob,
} from "../services/welcomeSmsService.js";

/**
 * Welcome MMS and 24-hour 0-resort nudge.
 *
 * ENABLE_WELCOME_SMS_CRON and ENABLE_WELCOME_NUDGE_CRON must be exactly
 * "true" or the matching job is not scheduled. Both default off. Merging
 * this file does not send SMS or MMS. Do not set the variables in this repo.
 */
export const WELCOME_SMS_CRON_ENV = "ENABLE_WELCOME_SMS_CRON";
export const WELCOME_NUDGE_CRON_ENV = "ENABLE_WELCOME_NUDGE_CRON";

/** Every 5 minutes so a 5-10 minute post-signup delay can fire. */
export const WELCOME_SMS_CRON = "*/5 * * * *";
/** Hourly, matching the spec's 24-hour check. */
export const WELCOME_NUDGE_CRON = "0 * * * *";

export function isWelcomeSmsCronEnabled(env = process.env) {
  return env?.ENABLE_WELCOME_SMS_CRON === "true";
}

export function isWelcomeNudgeCronEnabled(env = process.env) {
  return env?.ENABLE_WELCOME_NUDGE_CRON === "true";
}

export function startWelcomeSmsCron({
  schedule = cron.schedule,
  env = process.env,
  runWelcome = () => runWelcomeVcardJob({ env }),
  runNudge = () => runZeroResortNudgeJob({ env }),
  log = console.log,
} = {}) {
  const scheduled = { welcome: false, nudge: false };

  if (!isWelcomeSmsCronEnabled(env)) {
    log(
      `Welcome MMS cron not scheduled. ${WELCOME_SMS_CRON_ENV} is not true.`
    );
  } else {
    schedule(WELCOME_SMS_CRON, async () => {
      log("Running welcome MMS job...");
      try {
        const result = await runWelcome();
        log(
          `Welcome MMS job sent=${result?.sent ?? 0} skipped=${result?.skipped ?? 0} failed=${result?.failed ?? 0}`
        );
      } catch (err) {
        log(`ALERT welcome MMS job crashed: ${err?.message || err}`);
      }
    });
    scheduled.welcome = true;
    log("Welcome MMS cron scheduled every 5 minutes.");
  }

  if (!isWelcomeNudgeCronEnabled(env)) {
    log(
      `0-resort nudge cron not scheduled. ${WELCOME_NUDGE_CRON_ENV} is not true.`
    );
  } else {
    schedule(WELCOME_NUDGE_CRON, async () => {
      log("Running 0-resort nudge job...");
      try {
        const result = await runNudge();
        log(
          `0-resort nudge job sent=${result?.sent ?? 0} skipped=${result?.skipped ?? 0} failed=${result?.failed ?? 0}`
        );
      } catch (err) {
        log(`ALERT 0-resort nudge job crashed: ${err?.message || err}`);
      }
    });
    scheduled.nudge = true;
    log("0-resort nudge cron scheduled hourly.");
  }

  return { scheduled };
}

export default startWelcomeSmsCron;
