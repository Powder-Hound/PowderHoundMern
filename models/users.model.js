import mongoose from "mongoose";
import { looseAttribution } from "../utils/kitProfile.js";

const attributionPath = () => ({
  type: String,
  required: false,
  default: "",
  set: (value) => looseAttribution(value),
});

const userSchema = new mongoose.Schema(
  {
    permissions: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
      required: true,
    },
    name: {
      type: String,
      required: false,
      default: "",
    },
    password: {
      type: String,
      required: false,
    },
    areaCode: {
      type: Number,
      required: true,
      default: 1,
    },
    phoneNumber: {
      type: String,
      required: true,
      unique: true,
    },
    phoneVerifySID: {
      type: String,
      required: true,
    },
    email: {
      type: String,
      required: false,
      default: "",
      set: (value) => (value == null ? "" : String(value).trim().toLowerCase()),
      validate: {
        validator: function (value) {
          if (value === "" || value == null) return true;
          return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
            value
          );
        },
        message: (props) => `${props.value} is not a valid email`,
      },
    },
    // Marketing opt-in is separate from notificationsActive.email (storm alerts)
    // and from merely storing an address. Entering email ≠ consent.
    emailMarketingConsent: {
      type: Boolean,
      required: false,
      default: false,
    },
    emailMarketingConsentAt: {
      type: Date,
      required: false,
      default: null,
    },
    emailSource: {
      type: String,
      required: false,
      default: "",
    },
    // Signup channel for Kit src-* tags. Written by POST /auth/signup.
    // Empty on older rows: backfill cannot treat those as /go.
    // Does not replace emailSource (where the address was entered).
    signupSource: attributionPath(),
    // Optional /go attribution. Accepted on create. Never required.
    ref: attributionPath(),
    utm_source: attributionPath(),
    from: attributionPath(),
    zipCode: {
      type: String,
      required: false, // Optional field
      default: "", // Default value if not provided
      validate: {
        validator: function (v) {
          return v === "" || /^\d{5}(-\d{4})?$/.test(v);
          // Allows empty string or valid zip code formats (e.g., 12345 or 12345-6789)
        },
        message: (props) => `${props.value} is not a valid zip code!`,
      },
    },
    // Optional IATA code. Empty when unset. Invalid values are rejected by the
    // preferences/user update handlers and dropped on signup before save.
    homeAirport: {
      type: String,
      required: false,
      default: "",
      set: (value) => {
        if (value == null) return "";
        if (typeof value !== "string") return value;
        return value.trim().toUpperCase();
      },
      validate: {
        validator(value) {
          return value == null || value === "" || /^[A-Z]{3}$/.test(value);
        },
        message: "homeAirport must be a 3-letter IATA code",
      },
    },
    // Unset stays unset so Kit japan_interest can be empty. false is 'no'.
    japanInterest: {
      type: Boolean,
      required: false,
    },
    // Opt-in for the Kit want-deals tag. Separate from emailMarketingConsent.
    dealsOptIn: {
      type: Boolean,
      required: false,
      default: false,
    },

    pushToken: {
      type: String,
      default: "",
    },

    notificationsActive: {
      phone: {
        type: Boolean,
        default: true,
      },
      email: {
        type: Boolean,
        default: false,
      },
      pushNotification: {
        type: Boolean,
        default: false,
      },
    },
    resortPreference: {
      skiPass: {
        Ikon: { type: Boolean, default: false },
        Epic: { type: Boolean, default: false },
        Indy: { type: Boolean, default: false },
        MountainCollective: { type: Boolean, default: false },
      },
      resorts: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Resort",
        },
      ],
      lodging: {
        slopeside: {
          type: Boolean,
          default: false,
        },
        luxury: {
          type: Boolean,
          default: false,
        },
        budget: {
          type: Boolean,
          default: false,
        },
        value: {
          type: Boolean,
          default: false,
        },
      },
    },
    activityPreference: {
      skiing: { type: Boolean, default: false },
      snowboarding: { type: Boolean, default: false },
    },
    alertThreshold: {
      preferredResorts: { type: Number, default: 12 },
      anyResort: { type: Number, default: 18 },
      snowfallPeriod: {
        type: Number,
        enum: [24, 48],
        default: 24,
      },
      uom: {
        type: String,
        enum: ["cm", "mm", "in"],
        default: "in",
      },
    },
    signupSteps: {
      init: { type: Boolean, default: true },
      chooseResort: { type: Boolean, default: false },
      setParams: { type: Boolean, default: false },
      notifications: { type: Boolean, default: false },
      lodging: { type: Boolean, default: false },
      allSet: { type: Boolean, default: false },
    },
    lastLoggedIn: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true, // Adds createdAt and updatedAt fields automatically
  }
);

// Last-season collection. Do not add a second users table.
export const User = mongoose.model("User", userSchema, "users");
