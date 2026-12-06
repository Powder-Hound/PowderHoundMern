import express from "express";
import { getDeals, postDealsFeed } from "../controllers/deals.controller.js";

const dealsRouter = express.Router();

dealsRouter.get("/", getDeals);
dealsRouter.post("/feed", postDealsFeed);

export default dealsRouter;
