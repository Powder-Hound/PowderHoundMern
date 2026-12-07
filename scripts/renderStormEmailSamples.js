/**
 * Writes the draft storm-email samples (html, txt, 600px png).
 * Does not send mail.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import puppeteer from "puppeteer";
import { renderStormEmailHtml } from "../utils/emailUtils.js";
import { composeStormEmail } from "../utils/stormRadar.js";
import { altaAndTwoMore, altaOnly } from "../tests/fixtures/stormEmailSamples.js";

const outDir = resolve(process.argv[2] || "/opt/cursor/artifacts");

const samples = [
  ["storm_email_alta_and_2_more", altaAndTwoMore()],
  ["storm_email_one_hill", altaOnly()],
];

mkdirSync(outDir, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 600, height: 800, deviceScaleFactor: 1 });
  for (const [name, input] of samples) {
    const email = composeStormEmail(input);
    const html = renderStormEmailHtml(email);
    const htmlPath = resolve(outDir, `${name}.html`);
    const txtPath = resolve(outDir, `${name}.txt`);
    const pngPath = resolve(outDir, `${name}.png`);
    writeFileSync(htmlPath, html);
    writeFileSync(txtPath, email.text.endsWith("\n") ? email.text : `${email.text}\n`);
    await page.goto(`file://${htmlPath}`, { waitUntil: "load" });
    const height = await page.evaluate(() => Math.ceil(document.body.scrollHeight));
    await page.setViewport({ width: 600, height, deviceScaleFactor: 1 });
    await page.screenshot({ path: pngPath });
    console.log(name, email.subject);
    console.log(htmlPath);
    console.log(txtPath);
    console.log(pngPath);
  }
} finally {
  await browser.close();
}
