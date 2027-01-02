import mongoose from "mongoose";
import { looseAttribution } from "../utils/kitProfile.js";
import { DEFAULT_STICK_INCHES } from "../utils/stormRadar.js";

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
    utm_medium: attributionPath(),
    utm_campaign: attributionPath(),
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
    // Welcome MMS / 0-resort nudge / catch-up card. Null until Twilio accepts.
    // Absent on older rows, which keeps them unchanged.
    welcome_vcard_sent_at: {
      type: Date,
      required: false,
      default: null,
    },
    zero_resort_nudge_sent_at: {
      type: Date,
      required: false,
      default: null,
    },
    contact_card_sent_at: {
      type: Date,
      required: false,
      default: null,
    },
    // Inbound SMS STOP/START. Absent on older rows, which keeps them unchanged.
    smsOptOut: {
      type: new mongoose.Schema(
        {
          status: {
            type: String,
            enum: ["in", "out"],
            required: false,
          },
          keyword: {
            type: String,
            required: false,
          },
          at: {
            type: Date,
            required: false,
          },
        },
        { _id: false }
      ),
      required: false,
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
      preferredResorts: { type: Number, default: DEFAULT_STICK_INCHES },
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
