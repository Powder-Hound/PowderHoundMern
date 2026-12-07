/**
 * Writes draft storm-email samples: html, txt, and PNGs.
 * Each sample is shot in light, dark, and an invert approximation,
 * at 600px and 375px. Does not send mail.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import puppeteer from "puppeteer";
import { renderStormEmailHtml } from "../utils/emailUtils.js";
import { composeStormEmail } from "../utils/stormRadar.js";
import {
  altaAndOneMore,
  altaAndTwoMore,
  altaOnly,
} from "../tests/fixtures/stormEmailSamples.js";

const outDir = resolve(process.argv[2] || "/opt/cursor/artifacts");
const samples = [
  ["storm_email_alta_and_2_more", altaAndTwoMore()],
  ["storm_email_one_hill", altaOnly()],
  ["storm_email_alta_and_one_more", altaAndOneMore()],
];
const widths = [600, 375];
const modes = ["light", "dark", "invert"];

mkdirSync(outDir, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

async function prepare(page, mode) {
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: mode === "dark" ? "dark" : "light" },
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
}

try {
  const page = await browser.newPage();
  for (const [name, input] of samples) {
    const email = composeStormEmail(input);
    const html = renderStormEmailHtml(email);
    const htmlPath = resolve(outDir, `${name}.html`);
    const txtPath = resolve(outDir, `${name}.txt`);
    writeFileSync(htmlPath, html);
    writeFileSync(txtPath, email.text.endsWith("\n") ? email.text : `${email.text}\n`);
    console.log(name, email.subject);

    for (const width of widths) {
      for (const mode of modes) {
        await page.setViewport({ width, height: 900, deviceScaleFactor: 1 });
        await page.goto(`file://${htmlPath}`, { waitUntil: "load" });
        await prepare(page, mode);
        const height = await page.evaluate(() => Math.ceil(document.body.scrollHeight));
        await page.setViewport({
          width,
          height: Math.max(height, 200),
          deviceScaleFactor: 1,
        });
        const pngPath = resolve(outDir, `${name}_${mode}_${width}.png`);
        await page.screenshot({ path: pngPath });
        console.log(pngPath);
      }
    }
  }
} finally {
  await browser.close();
}
