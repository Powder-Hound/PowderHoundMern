import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import { daysBetween, formatStormDate, utcDay } from "./stormRadar.js";

const PAPER = "#F2EDE4";
const INK = "#161410";
const SIGNAL = "#C4452D";
const LABEL = "#5C574E";

const WIDTH = 1120;
const HEIGHT = 496;
const PAD = 56;

const fontDir = join(dirname(fileURLToPath(import.meta.url)), "../assets/email-fonts");

let fontsPromise;

function loadFonts() {
  if (!fontsPromise) {
    fontsPromise = Promise.resolve([
      {
        name: "IBM Plex Sans",
        data: readFileSync(join(fontDir, "IBMPlexSans-Regular.ttf")),
        weight: 400,
        style: "normal",
      },
      {
        name: "IBM Plex Sans",
        data: readFileSync(join(fontDir, "IBMPlexSans-Medium.ttf")),
        weight: 500,
        style: "normal",
      },
      {
        name: "Newsreader",
        data: readFileSync(join(fontDir, "Newsreader-Variable.ttf")),
        weight: 500,
        style: "normal",
      },
    ]);
  }
  return fontsPromise;
}

function el(style, children) {
  return { type: "div", props: { style, children } };
}

/** 48px on the 560 artboard, down to a 36px floor when the name is long. */
export function stormCardHillSize(hill) {
  const len = [...String(hill)].length;
  if (len <= 12) return 48;
  return Math.max(36, 48 - (len - 12));
}

function leadPhrase(start, now) {
  const lead = daysBetween(now, start);
  if (!Number.isFinite(lead)) return "";
  if (lead <= 0) return "today";
  if (lead === 1) return "1 day out";
  return `${lead} days out`;
}

export function stormCardWindowLine(start, end, now = new Date()) {
  const when = formatStormDate(start, end);
  const lead = leadPhrase(start, now);
  return lead ? `${when}, ${lead}` : when;
}

function cleanHill(value) {
  const hill = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/\s+/g, " ");
  if (!hill || hill.length > 80) return "";
  if (/[<>]/.test(hill)) return "";
  return hill;
}

function cleanInches(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 99) return null;
  return n;
}

function cleanDate(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return "";
  const day = utcDay(raw);
  if (!day || day.toISOString().slice(0, 10) !== raw) return "";
  return raw;
}

export function parseStormCardQuery(query = {}) {
  const hill = cleanHill(query.hill);
  const inches = cleanInches(query.in);
  const stick = cleanInches(query.stick);
  const start = cleanDate(query.start);
  const end = cleanDate(query.end);
  if (!hill || inches == null || stick == null || !start || !end) {
    return { ok: false };
  }
  return { ok: true, params: { hill, inches, stick, start, end } };
}

export function stormCardCacheKey(params) {
  return [params.hill, params.inches, params.start, params.end, params.stick].join("|");
}

const CACHE_MAX = 200;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const cache = new Map();
let renderCount = 0;

export function stormCardRenderCount() {
  return renderCount;
}

export function resetStormCardCache() {
  cache.clear();
  renderCount = 0;
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.exp) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, hit);
  return hit.png;
}

function cacheSet(key, png) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  cache.set(key, { png, exp: Date.now() + CACHE_TTL_MS });
}

export async function renderStormCardPng(params, now = new Date()) {
  const fonts = await loadFonts();
  const hillSize = stormCardHillSize(params.hill) * 2;
  const windowLine = stormCardWindowLine(params.start, params.end, now);
  const svg = await satori(
    el(
      {
        width: "100%",
        height: "100%",
        backgroundColor: PAPER,
        color: INK,
        display: "flex",
        flexDirection: "column",
        boxSizing: "border-box",
        border: "2px solid #5C574E",
      },
      [
        el(
          {
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            height: "100%",
            width: "100%",
            boxSizing: "border-box",
            paddingTop: PAD,
            paddingBottom: PAD,
            paddingLeft: 64,
            paddingRight: 64,
          },
          [
            el({ display: "flex", flexDirection: "column" }, [
              el(
                {
                  fontFamily: "Newsreader",
                  fontWeight: 500,
                  fontSize: hillSize,
                  lineHeight: 1,
                  letterSpacing: "-0.02em",
                  color: INK,
                },
                params.hill
              ),
              el(
                {
                  fontFamily: "Newsreader",
                  fontWeight: 500,
                  fontSize: 128,
                  lineHeight: 1,
                  letterSpacing: "-0.03em",
                  color: SIGNAL,
                  marginTop: 12,
                },
                `${params.inches}"`
              ),
            ]),
            el({ display: "flex", flexDirection: "column" }, [
              el(
                {
                  fontFamily: "IBM Plex Sans",
                  fontWeight: 400,
                  fontSize: 52,
                  lineHeight: 1.1,
                  color: INK,
                },
                windowLine
              ),
              el(
                {
                  fontFamily: "IBM Plex Sans",
                  fontWeight: 400,
                  fontSize: 52,
                  lineHeight: 1.1,
                  color: LABEL,
                  marginTop: 8,
                },
                `Your stick is ${params.stick}"`
              ),
            ]),
          ]
        ),
      ]
    ),
    { width: WIDTH, height: HEIGHT, fonts }
  );
  const png = new Resvg(svg).render().asPng();
  return Buffer.from(png);
}

export async function renderStormCardCached(params, now = new Date()) {
  const key = stormCardCacheKey(params);
  const hit = cacheGet(key);
  if (hit) return hit;
  renderCount += 1;
  const png = await renderStormCardPng(params, now);
  cacheSet(key, png);
  return png;
}
