/**
 * Draft v4 previews: Alta at 375px, light and invert, images on and blocked.
 * Card bytes come from the satori route renderer. The wordmark plate in the
 * images-on shot is a local stand-in so the preview does not fetch powalert.com.
 * Does not request any Expedia URL.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import satori from "satori";
import { Resvg } from "@resvg/resvg-js";
import puppeteer from "puppeteer";
import { renderStormEmailHtml, stormCardUrl } from "../utils/emailUtils.js";
import { renderStormCardPng } from "../utils/stormCard.js";
import { altaOnly } from "../tests/fixtures/stormEmailSamples.js";

const outDir = resolve(process.argv[2] || "/opt/cursor/artifacts");
const fontDir = join(dirname(fileURLToPath(import.meta.url)), "../assets/email-fonts");
const now = new Date("2026-12-07T12:00:00.000Z");
const cardParams = {
  hill: "Alta",
  inches: 14,
  start: "2026-12-16",
  end: "2026-12-17",
  stick: 12,
};
const bed = "https://expedia.com/affiliates/powalert/altaskiarea";

mkdirSync(outDir, { recursive: true });

const card = await renderStormCardPng(cardParams, now);
const cardPath = resolve(outDir, "storm_email_v4_card_alta.png");
writeFileSync(cardPath, card);

const plex = readFileSync(join(fontDir, "IBMPlexSans-Medium.ttf"));
const wordSvg = await satori(
  {
    type: "div",
    props: {
      style: {
        width: "100%",
        height: "100%",
        backgroundColor: "#F2EDE4",
        color: "#161410",
        display: "flex",
        alignItems: "center",
        fontFamily: "IBM Plex Sans",
        fontWeight: 500,
        fontSize: 30,
        letterSpacing: "0.005em",
      },
      children: "PowAlert",
    },
  },
  {
    width: 236,
    height: 88,
    fonts: [{ name: "IBM Plex Sans", data: plex, weight: 500, style: "normal" }],
  }
);
const wordmark = Buffer.from(new Resvg(wordSvg).render().asPng());

const sample = altaOnly();
const html = renderStormEmailHtml({
  subject: "Alta hit the stick",
  text: "",
  triggered: [{ ...sample.triggered[0], bedUrl: bed }],
  monitoring: [],
  cardUrl: stormCardUrl(cardParams, {
    STORM_EMAIL_PUBLIC_BASE_URL: "https://powalert.com",
  }),
});
const htmlPath = resolve(outDir, "storm_email_v4_alta.html");
writeFileSync(htmlPath, html);

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

async function shoot(page, { mode, images, filename }) {
  await page.setViewport({ width: 375, height: 900, deviceScaleFactor: 1 });
  await page.setRequestInterception(true);
  const onRequest = (request) => {
    const url = request.url();
    if (url.includes("expedia.com")) {
      request.abort();
      return;
    }
    if (request.resourceType() !== "image") {
      request.continue();
      return;
    }
    if (!images) {
      request.abort();
      return;
    }
    if (url.includes("wordmark-120")) {
      request.respond({ status: 200, contentType: "image/png", body: wordmark });
      return;
    }
    if (url.includes("card.png")) {
      request.respond({ status: 200, contentType: "image/png", body: card });
      return;
    }
    request.abort();
  };
  page.on("request", onRequest);
  try {
    await page.goto(`file://${htmlPath}`, { waitUntil: "load" });
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: "light" },
    ]);
    await page.evaluate((active) => {
      const root = document.documentElement;
      root.style.filter = "";
      root.removeAttribute("data-ogsc");
      root.removeAttribute("data-ogsb");
      if (active === "invert") {
        root.setAttribute("data-ogsc", "");
        root.setAttribute("data-ogsb", "");
        root.style.filter = "invert(1) hue-rotate(180deg)";
      }
    }, mode);
    const height = await page.evaluate(() => Math.ceil(document.body.scrollHeight));
    await page.setViewport({ width: 375, height: Math.max(height, 200), deviceScaleFactor: 1 });
    const pngPath = resolve(outDir, filename);
    await page.screenshot({ path: pngPath });
    console.log(pngPath);
  } finally {
    page.off("request", onRequest);
    await page.setRequestInterception(false);
  }
}

try {
  const page = await browser.newPage();
  const shots = [
    ["light", true, "storm_email_v4_alta_light_375_images.png"],
    ["light", false, "storm_email_v4_alta_light_375_blocked.png"],
    ["invert", true, "storm_email_v4_alta_invert_375_images.png"],
    ["invert", false, "storm_email_v4_alta_invert_375_blocked.png"],
  ];
  for (const [mode, images, filename] of shots) {
    await shoot(page, { mode, images, filename });
  }
  console.log(cardPath);
} finally {
  await browser.close();
}
