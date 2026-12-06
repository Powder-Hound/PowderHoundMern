import { Resort } from "../models/resorts.model.js";
import {
  certainDroppedIdSet,
  resolveResortId,
  resolveResortIdList,
} from "../utils/resortDedupe.js";

export const createResort = async (req, res) => {
  if (req.permissions === "admin") {
    try {
      const resort = new Resort(req.body);
      await resort.save();
      res.status(201).send({ success: true, data: resort });
    } catch (error) {
      res.status(500).send({
        success: false,
        message: "Error creating resort",
        error: error,
      });
    }
  } else {
    res.status(401).send({ success: false, message: "Unauthorized" });
  }
};

export const getResort = async (req, res) => {
  try {
    const resort = await Resort.findById(resolveResortId(req.params.id)).populate(
      "expediaLink"
    );
    if (resort) {
      res.status(200).send({ success: true, data: resort });
    } else {
      res.status(404).send({ success: false, message: "Resort not found" });
    }
  } catch (error) {
    res.status(500).send({
      success: false,
      message: "Error retrieving resort",
      error: error,
    });
  }
};

export const findResort = async (req, res) => {
  let query = {};
  if (req.query.state) {
    query.State = req.query.state;
  }
  if (req.query.name) {
    query["Ski Resort Name"] = { $regex: req.query.name, $options: "i" };
  }
  if (req.query.id) {
    query._id = req.query.state;
  }
  if (!req.query.name && !req.query.state) {
    try {
      const resort = await Resort.distinct("State");
      if (resort) {
        res.status(200).send({ success: true, data: resort });
      }
    } catch (error) {
      res.status(500).send({
        success: false,
        message: "Error retrieving resort",
        error: error,
      });
    }
  } else {
    try {
      const resort = await Resort.find(query).populate("expediaLink");
      if (resort) {
        res.status(200).send({ success: true, data: resort });
      } else {
        res.status(404).send({ success: false, message: "Resort not found" });
      }
    } catch (error) {
      res.status(500).send({
        success: false,
        message: "Error retrieving resort",
        error: error,
      });
    }
  }
};

export const findListOfResorts = async (req, res) => {
  let ids = req.query.ids;

  if (!ids) {
    return res
      .status(400)
      .send({ success: false, message: "No ids provided in query" });
  }

  // If ids is not already an array, split the comma-separated string
  if (!Array.isArray(ids)) {
    ids = ids.split(",").map((id) => id.trim());
  }

  try {
    const resorts = await Resort.find({
      _id: { $in: resolveResortIdList(ids) },
    }).populate("expediaLink");
    res.status(200).send({ success: true, data: resorts });
  } catch (error) {
    res.status(500).send({ success: false, message: error.message || error });
  }
};

const HARVEST_RESORT_FIELDS = {
  _id: 1,
  resortName: 1,
  State: 1,
  Ikon: 1,
  Epic: 1,
  Indy: 1,
  "Mountain Collective": 1,
};

export const getHarvestResorts = async (req, res) => {
  try {
    const hidden = certainDroppedIdSet();
    const resorts = await Resort.find({}, HARVEST_RESORT_FIELDS).lean();
    // Hide CERTAIN duplicate ids. The migration still deletes them; this is
    // only so signup chips do not list both names before that write runs.
    const data = resorts.filter((resort) => !hidden.has(String(resort._id)));
    return res.status(200).send({
      success: true,
      data,
    });
  } catch (error) {
    res.status(500).send({
      success: false,
      message: "Error retrieving harvest resorts",
      error: error,
    });
  }
};

export const getAllResorts = async (req, res) => {
  try {
    const hidden = certainDroppedIdSet();
    const resorts = await Resort.find({}).populate("expediaLink");
    return res.status(200).send({
      success: true,
      resorts: {
        data: resorts.filter((resort) => !hidden.has(String(resort._id))),
      },
    });
  } catch (error) {
    res.status(500).send({
      success: false,
      message: "Error retrieving resorts",
      error: error,
    });
  }
};

export const updateResort = async (req, res) => {
  if (req.permissions === "admin") {
    try {
      const updatedResort = await Resort.findByIdAndUpdate(
        resolveResortId(req.params.id),
        req.body,
        { new: true }
      ).populate("expediaLink");
      if (updatedResort) {
        res.status(200).send({ success: true, data: updatedResort });
      } else {
        res.status(404).send({ success: false, message: "Resort not found" });
      }
    } catch (error) {
      res.status(500).send({
        success: false,
        message: "Error updating resort",
        error: error,
      });
    }
  } else {
    res.status(401).send({ success: false, message: "Unauthorized" });
  }
};

export const deleteResort = async (req, res) => {
  if (req.permissions === "admin") {
    try {
      const requested = String(req.params.id);
      const resolved = resolveResortId(requested);
      if (resolved !== requested) {
        return res.status(409).send({
          success: false,
          message: `Resort ${requested} is an alias of ${resolved} and was not deleted.`,
        });
      }
      const deletedResort = await Resort.findByIdAndDelete(requested);
      if (deletedResort) {
        res.status(200).send({ success: true, data: deletedResort });
      } else {
        res.status(404).send({ success: false, message: "Resort not found" });
      }
    } catch (error) {
      res.status(500).send({
        success: false,
        message: "Error deleting resort",
        error: error,
      });
    }
  } else {
    res.status(401).send({ success: false, message: "Unauthorized" });
  }
};
