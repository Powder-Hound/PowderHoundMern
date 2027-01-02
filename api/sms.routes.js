import express from "express";
import twilio from "twilio";
import { User } from "../models/users.model.js";
import { SmsSuppression } from "../models/smsSuppression.model.js";
import { createInboundSmsHandler } from "../utils/smsInbound.js";
import { createSmsStatusHandler } from "../utils/smsStatus.js";

const smsRouter = express.Router();

const twilioDeps = {
  findUsers: (query) => User.find(query),
  updateUsers: (query, update) => User.updateMany(query, update),
  authToken: () => process.env.TWILIO_AUTH_TOKEN || "",
  blocks: SmsSuppression,
  env: process.env,
  validateRequest: (token, signature, url, params) =>
    twilio.validateRequest(token, signature, url, params),
};

smsRouter.post("/inbound", createInboundSmsHandler(twilioDeps));
smsRouter.post("/status", createSmsStatusHandler(twilioDeps));

export default smsRouter;
