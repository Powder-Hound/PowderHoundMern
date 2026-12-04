import { ExpediaLink } from "../models/expediaLink.model.js";
import {
  chooseExpediaLinkDoc,
  linkListError,
  presentExpediaLinkDocs,
} from "../utils/expediaAffiliateLinks.js";

// Get all Expedia links. One document per resort, malformed links omitted.
export const getAllExpediaLinks = async (req, res) => {
  try {
    const expediaLinks = await ExpediaLink.find().populate(
      "resortId",
      "resortName"
    );
    res.status(200).send(presentExpediaLinkDocs(expediaLinks));
  } catch (error) {
    res.status(500).send({ message: "Server error", error: error.message });
  }
};

// Get Expedia links for a specific resort
export const getExpediaLinksByResort = async (req, res) => {
  try {
    const { resortId } = req.params;
    const docs = await ExpediaLink.find({ resortId }).populate(
      "resortId",
      "resortName"
    );
    const expediaLink = chooseExpediaLinkDoc(docs);

    if (!expediaLink) {
      return res
        .status(404)
        .send({ message: "No Expedia links found for this resort" });
    }

    res.status(200).send(expediaLink);
  } catch (error) {
    res.status(500).send({ message: "Server error", error: error.message });
  }
};

// Add new Expedia links for a resort
export const addExpediaLinks = async (req, res) => {
  try {
    const { resortId, links } = req.body;

    if (!resortId || !Array.isArray(links)) {
      return res.status(400).send({ message: "Invalid data format" });
    }
    const linkProblem = linkListError(links);
    if (linkProblem) {
      return res.status(400).send({ message: linkProblem });
    }

    const newExpediaLink = new ExpediaLink({ resortId, links });
    await newExpediaLink.save();

    res.status(201).send({
      message: "Expedia links added successfully",
      expediaLink: newExpediaLink,
    });
  } catch (error) {
    res.status(500).send({ message: "Server error", error: error.message });
  }
};

// Update Expedia links for a resort
export const updateExpediaLinks = async (req, res) => {
  try {
    const { resortId } = req.params;
    const { links } = req.body;

    if (!Array.isArray(links)) {
      return res.status(400).send({ message: "Links should be an array" });
    }
    const linkProblem = linkListError(links);
    if (linkProblem) {
      return res.status(400).send({ message: linkProblem });
    }

    const updatedExpediaLink = await ExpediaLink.findOneAndUpdate(
      { resortId },
      { links },
      { new: true, upsert: true } // Create if doesn't exist
    );

    res.status(200).send({
      message: "Expedia links updated successfully",
      expediaLink: updatedExpediaLink,
    });
  } catch (error) {
    res.status(500).send({ message: "Server error", error: error.message });
  }
};

// Delete Expedia links for a resort
export const deleteExpediaLinks = async (req, res) => {
  try {
    const { resortId } = req.params;

    const deletedExpediaLink = await ExpediaLink.findOneAndDelete({ resortId });

    if (!deletedExpediaLink) {
      return res
        .status(404)
        .send({ message: "No Expedia links found to delete" });
    }

    res.status(200).send({ message: "Expedia links deleted successfully" });
  } catch (error) {
    res.status(500).send({ message: "Server error", error: error.message });
  }
};
