import { Resort } from "../models/resorts.model.js";
import {
  attachPublicForecastFields,
  attachPublicForecastFieldsToList,
} from "../utils/forecastPoint.js";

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
    const resort = await Resort.findById(req.params.id).populate("expediaLink");
    if (resort) {
      res.status(200).send({ success: true, data: attachPublicForecastFields(resort) });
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
  if (req.query.country) {
    query.Country = req.query.country;
  }
  if (req.query.name) {
    query["Ski Resort Name"] = { $regex: req.query.name, $options: "i" };
  }
  if (req.query.id) {
    query._id = req.query.state;
  }
  if (!req.query.name && !req.query.state && !req.query.country) {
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
        res.status(200).send({
          success: true,
          data: attachPublicForecastFieldsToList(resort),
        });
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
    const resorts = await Resort.find({ _id: { $in: ids } }).populate(
      "expediaLink"
    );
    res.status(200).send({
      success: true,
      data: attachPublicForecastFieldsToList(resorts),
    });
  } catch (error) {
    res.status(500).send({ success: false, message: error.message || error });
  }
};

const HARVEST_RESORT_FIELDS = {
  _id: 1,
  resortName: 1,
  State: 1,
  Country: 1,
  Ikon: 1,
  Epic: 1,
  Indy: 1,
  "Mountain Collective": 1,
  Latitude: 1,
  Longitude: 1,
  forecastPoint: 1,
  baseElevationFt: 1,
};

// Public 15-day pages read this short list. Keep the original harvest keys
// and add the same forecast elevation fields used on full resort documents.
export function toHarvestResort(resort) {
  const decorated = attachPublicForecastFields(resort);
  return {
    _id: decorated._id,
    resortName: decorated.resortName,
    State: decorated.State,
    Country: decorated.Country,
    Ikon: decorated.Ikon,
    Epic: decorated.Epic,
    Indy: decorated.Indy,
    "Mountain Collective": decorated["Mountain Collective"],
    forecastElevationFt: decorated.forecastElevationFt,
    forecastPointLabel: decorated.forecastPointLabel,
  };
}

export const getHarvestResorts = async (req, res) => {
  try {
    const resorts = await Resort.find({}, HARVEST_RESORT_FIELDS).lean();
    const data = resorts.map((resort) => toHarvestResort(resort));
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
    const resorts = await Resort.find({}).populate("expediaLink");
    return res.status(200).send({
      success: true,
      resorts: {
        data: attachPublicForecastFieldsToList(resorts),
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
        req.params.id,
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
      const deletedResort = await Resort.findByIdAndDelete(req.params.id);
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
