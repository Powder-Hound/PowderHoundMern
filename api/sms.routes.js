import express from "express";
import twilio from "twilio";
import { User } from "../models/users.model.js";
import { createInboundSmsHandler } from "../utils/smsInbound.js";

const smsRouter = express.Router();

smsRouter.post(
  "/inbound",
  createInboundSmsHandler({
    findUsers: (query) => User.find(query),
    updateUsers: (query, update) => User.updateMany(query, update),
    authToken: () => process.env.TWILIO_AUTH_TOKEN || "",
    validateRequest: (token, signature, url, params) =>
      twilio.validateRequest(token, signature, url, params),
  })
);

export default smsRouter;
