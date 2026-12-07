import mongoose from "mongoose";
import { User } from "../models/users.model.js";
import argon2 from "argon2";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import { digitsPhone } from "../utils/phone.js";
import { applyEmailPreferenceFields, isValidEmail, normalizeEmail } from "../utils/email.js";
import { queueKitSync } from "../services/kitSync.js";
import {
  applySignupAttribution,
  collectProfileFields,
  resolveDealsOptIn,
} from "../utils/kitProfile.js";
dotenv.config();

const SERVER_OWNED_USER_FIELDS = [
  "permissions",
  "emailMarketingConsentAt",
  "phoneVerifySID",
];

const phoneLookupFilter = (phoneNumber) => {
  const digits = digitsPhone(phoneNumber);
  const or = [];
  if (phoneNumber) or.push({ phoneNumber });
  if (digits) {
    or.push({ phoneNumber: digits }, { phoneNumber: `+${digits}` });
  }
  return or.length ? { $or: or } : { phoneNumber: null };
};

const hashPassword = async (password) => {
  try {
    const hash = await argon2.hash(password);
    return hash;
  } catch (err) {
    console.error(err);
    throw new Error("Error hashing password");
  }
};

export const createUser = async (req, res) => {
  const user = { ...(req.body || {}) };
  const phoneNumber = digitsPhone(user.phoneNumber);

  if (!phoneNumber || !user.phoneVerifySID) {
    return res.status(400).send({
      success: false,
      message: "phoneNumber and phoneVerifySID are required",
    });
  }

  const profile = collectProfileFields(user, { dropInvalid: true });
  const requestedDeals = Object.prototype.hasOwnProperty.call(profile.fields, "dealsOptIn")
    ? profile.fields.dealsOptIn
    : undefined;
  const resolvedDeals = resolveDealsOptIn({
    requested: requestedDeals,
    email: user.email,
  });
  if (resolvedDeals.write) profile.fields.dealsOptIn = resolvedDeals.value;
  delete user.homeAirport;
  delete user.japanInterest;
  delete user.dealsOptIn;

  const newUser = new User({
    ...user,
    ...applySignupAttribution(user),
    ...profile.fields,
    name: user.name ?? "",
    phoneNumber,
  });

  if (newUser.password) {
    newUser.password = await hashPassword(user.password);
  }

  const token = jwt.sign(
    {
      username: newUser.name,
      userID: String(newUser._id),
      permissions: newUser.permissions,
    },
    process.env.JWT_SECRET
  );

  try {
    const savedUser = await newUser.save();
    res.status(201).send({ user: savedUser, token });
    queueKitSync(savedUser, "");
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).send({
        success: false,
        message: "Phone number already registered",
      });
    }
    res.status(500).send({
      success: false,
      message: "Error saving user",
      error: error?.message || error,
    });
  }
};

export const validateUsername = async (req, res) => {
  const value = req.body.username;
  try {
    const userInDB = await User.findOne({ username: value });
    if (userInDB) {
      return res
        .status(400)
        .send({ success: false, error: "Username already exists" });
    } else {
      return res.status(200).send({ success: true });
    }
  } catch (error) {
    res
      .status(500)
      .send({ success: false, message: "Error validating username" });
  }
};

export const login = async (req, res) => {
  const { phoneNumber } = req.body;

  try {
    const userInDB = await User.findOne(phoneLookupFilter(phoneNumber));
    if (!userInDB) {
      return res.status(404).send({
        success: false,
        message: "User not found. Please register first.",
      });
    }

    const token = jwt.sign(
      {
        username: userInDB.name,
        userID: String(userInDB._id),
        permissions: userInDB.permissions,
      },
      process.env.JWT_SECRET || "default_secret",
      { expiresIn: "1h" }
    );

    return res.status(201).send({
      token,
      user: userInDB,
    });
  } catch (error) {
    return res.status(500).send({
      success: false,
      message: "Error during login.",
      error: error.message,
    });
  }
};

export const getUser = async (req, res) => {
  const { id } = req.params;

  try {
    if (req.permissions === "admin" || req.userID === id) {
      const userInDB = await User.findById(id);
      if (!userInDB) {
        return res
          .status(404)
          .send({ success: false, message: "User not found" });
      }
      res.status(200).send({ success: true, data: userInDB });
    } else {
      res.status(401).send({ success: false, message: "Unauthorized" });
    }
  } catch (error) {
    res
      .status(500)
      .send({ success: false, message: "Error fetching user", error });
  }
};

const stripServerOwnedUserFields = (fields = {}) => {
  const next = { ...fields };
  for (const key of SERVER_OWNED_USER_FIELDS) {
    delete next[key];
  }
  return next;
};

const applyEmailUpdateOrError = ({ body, existing, updateFields }) => {
  const emailResult = applyEmailPreferenceFields({ body, existing });
  if (!emailResult.ok) {
    return emailResult;
  }
  Object.assign(updateFields, emailResult.fields);
  return { ok: true, email: emailResult.email };
};

const assignDealsOptIn = (updateFields, profileFields, email) => {
  const requested = Object.prototype.hasOwnProperty.call(profileFields, "dealsOptIn")
    ? profileFields.dealsOptIn
    : undefined;
  const emailCleared =
    Object.prototype.hasOwnProperty.call(updateFields, "email") &&
    !isValidEmail(updateFields.email);
  const resolved = resolveDealsOptIn({
    requested,
    email,
    emailCleared,
  });
  if (resolved.write) updateFields.dealsOptIn = resolved.value;
};

export const updateUser = async (req, res) => {
  const { id } = req.params;
  const updateFields = stripServerOwnedUserFields(req.body || {});

  try {
    if (req.permissions !== "admin" && req.userID !== id) {
      return res
        .status(401)
        .send({ success: false, message: "Unauthorized to update this user" });
    }

    console.log("Incoming update data:", updateFields);

    const existingUser = await User.findById(id);
    if (!existingUser) {
      return res
        .status(404)
        .send({ success: false, message: "User not found" });
    }

    const emailApplied = applyEmailUpdateOrError({
      body: req.body || {},
      existing: existingUser,
      updateFields,
    });
    if (!emailApplied.ok) {
      return res.status(emailApplied.status).send({
        success: false,
        message: emailApplied.message,
      });
    }

    const profile = collectProfileFields(updateFields);
    if (!profile.ok) {
      return res.status(profile.status).send({
        success: false,
        message: profile.message,
      });
    }
    Object.assign(updateFields, profile.fields);
    assignDealsOptIn(updateFields, profile.fields, emailApplied.email);

    if (updateFields.phoneNumber) {
      const digits = digitsPhone(updateFields.phoneNumber);
      if (!digits) {
        return res.status(400).send({
          success: false,
          message: "phoneNumber is invalid",
        });
      }
      updateFields.phoneNumber = digits;
    }

    // Convert resortPreference.resorts to an array of ObjectIds
    if (
      updateFields.resortPreference &&
      updateFields.resortPreference.resorts
    ) {
      if (!Array.isArray(updateFields.resortPreference.resorts)) {
        return res
          .status(400)
          .send({ success: false, message: "Resorts must be an array" });
      }

      try {
        updateFields.resortPreference.resorts =
          updateFields.resortPreference.resorts.map(
            (resortId) => new mongoose.Types.ObjectId(String(resortId))
          );
      } catch {
        return res.status(400).send({
          success: false,
          message: "Resorts must be valid MongoDB ObjectIds",
        });
      }
    }

    // 🔹 Hash new password if provided
    if (updateFields.password) {
      updateFields.password = await hashPassword(updateFields.password);
    }

    console.log("Processed update fields:", updateFields);

    const updatedUser = await User.findByIdAndUpdate(
      id,
      { $set: updateFields },
      { new: true, runValidators: true }
    );

    if (!updatedUser) {
      return res
        .status(404)
        .send({ success: false, message: "User not found" });
    }

    console.log("User updated successfully:", updatedUser);
    res.status(200).send({ success: true, data: updatedUser });
    queueKitSync(updatedUser, normalizeEmail(existingUser.email));
  } catch (error) {
    console.error("Update Error:", error);
    if (error?.name === "ValidationError") {
      return res.status(400).send({
        success: false,
        message: error.message,
        error,
      });
    }
    res
      .status(500)
      .send({ success: false, message: "Error updating user", error });
  }
};

/**
 * SPA preference write: set/clear optional email + marketing consent.
 * Email is never required. Consent is never inferred from an address.
 */
export const updateUserPreferences = async (req, res) => {
  const { id } = req.params;
  const body = req.body || {};

  try {
    if (req.permissions !== "admin" && req.userID !== id) {
      return res.status(401).send({
        success: false,
        message: "Unauthorized to update this user",
      });
    }

    const existingUser = await User.findById(id);
    if (!existingUser) {
      return res
        .status(404)
        .send({ success: false, message: "User not found" });
    }

    const updateFields = {};
    const emailApplied = applyEmailUpdateOrError({
      body,
      existing: existingUser,
      updateFields,
    });
    if (!emailApplied.ok) {
      return res.status(emailApplied.status).send({
        success: false,
        message: emailApplied.message,
      });
    }

    if (body.name !== undefined) {
      updateFields.name = String(body.name ?? "");
    }
    if (body.zipCode !== undefined) {
      updateFields.zipCode = body.zipCode;
    }
    if (body.notificationsActive !== undefined) {
      updateFields.notificationsActive = body.notificationsActive;
    }
    if (body.alertThreshold !== undefined) {
      updateFields.alertThreshold = body.alertThreshold;
    }
    if (body.resortPreference !== undefined) {
      updateFields.resortPreference = body.resortPreference;
      if (updateFields.resortPreference.resorts) {
        if (!Array.isArray(updateFields.resortPreference.resorts)) {
          return res
            .status(400)
            .send({ success: false, message: "Resorts must be an array" });
        }
        try {
          updateFields.resortPreference.resorts =
            updateFields.resortPreference.resorts.map(
              (resortId) => new mongoose.Types.ObjectId(String(resortId))
            );
        } catch {
          return res.status(400).send({
            success: false,
            message: "Resorts must be valid MongoDB ObjectIds",
          });
        }
      }
    }

    const profile = collectProfileFields(body);
    if (!profile.ok) {
      return res.status(profile.status).send({
        success: false,
        message: profile.message,
      });
    }
    Object.assign(updateFields, profile.fields);
    assignDealsOptIn(updateFields, profile.fields, emailApplied.email);

    const updatedUser = await User.findByIdAndUpdate(
      id,
      { $set: updateFields },
      { new: true, runValidators: true }
    );

    res.status(200).send({ success: true, data: updatedUser });
    queueKitSync(updatedUser, normalizeEmail(existingUser.email));
    return;
  } catch (error) {
    if (error?.name === "ValidationError") {
      return res.status(400).send({
        success: false,
        message: error.message,
        error,
      });
    }
    return res.status(500).send({
      success: false,
      message: "Error updating preferences",
      error: error?.message || error,
    });
  }
};

export const deleteUser = async (req, res) => {
  const { id } = req.params;

  try {
    if (req.permissions === "admin" || req.userID === id) {
      const deletedUser = await User.findByIdAndDelete(id);
      if (!deletedUser) {
        return res
          .status(404)
          .send({ success: false, message: "User not found" });
      }
      res.status(200).send({ success: true, data: deletedUser });
      queueKitSync(deletedUser, normalizeEmail(deletedUser.email), {
        deleted: true,
      });
    } else {
      res.status(401).send({ success: false, message: "Unauthorized" });
    }
  } catch (error) {
    res
      .status(500)
      .send({ success: false, message: "Error deleting user", error });
  }
};
