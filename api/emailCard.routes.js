import {
  parseStormCardQuery,
  renderStormCardCached,
} from "../utils/stormCard.js";

export function createStormCardHandler({ render = renderStormCardCached } = {}) {
  return async (req, res) => {
    const parsed = parseStormCardQuery(req.query || {});
    if (!parsed.ok) {
      res.set("Cache-Control", "no-store");
      return res.status(400).type("text").send("Bad card");
    }
    try {
      const png = await render(parsed.params);
      res.set("Cache-Control", "public, max-age=86400");
      res.set("Content-Type", "image/png");
      return res.status(200).send(png);
    } catch (error) {
      console.error("storm card render failed");
      res.set("Cache-Control", "no-store");
      return res.status(500).type("text").send("Card unavailable");
    }
  };
}
