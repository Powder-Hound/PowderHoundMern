import fetch from "node-fetch";
import dotenv from "dotenv";
import NodeCache from "node-cache"; // Add caching for API responses
import { sanitizeForecastError } from "../utils/forecastIngestSummary.js";
import {
  VISUAL_CROSSING_ELEMENTS,
  buildVisualCrossingTimelineUrl,
  mapArchiveDays,
  mapLiveForecastDays,
  timezoneForCoordinates,
  visualCrossingDateWindow,
} from "../utils/visualCrossingForecast.js";

dotenv.config();

const API_KEY = process.env.VISUALCROSSING_KEY;

// Initialize cache with a 1-hour TTL. The key includes elements so a deploy
// that asks for more fields does not reuse an hour of incomplete rows.
const weatherCache = new NodeCache({ stdTTL: 3600 });

export const fetchVisualCrossing = async (lat, long, fetchImpl = fetch) => {
  try {
    const cacheKey = `${lat},${long}|${VISUAL_CROSSING_ELEMENTS}`;
    const cachedData = weatherCache.get(cacheKey);

    if (cachedData) {
      console.log(`Cache hit for ${lat}, ${long}`);
      return cachedData;
    }

    const { startDate, endDate } = visualCrossingDateWindow(
      new Date(),
      timezoneForCoordinates(lat, long)
    );

    console.log(`Fetching data from ${startDate} to ${endDate}`);
    const response = await fetchImpl(
      buildVisualCrossingTimelineUrl({
        lat,
        long,
        startDate,
        endDate,
        apiKey: API_KEY,
      })
    );

    if (!response.ok) {
      throw new Error(`Error fetching data: ${response.statusText}`);
    }

    const data = await response.json();
    console.log("Raw API Response:", JSON.stringify(data, null, 2));

    const mappedAt = new Date();
    const forecast = mapLiveForecastDays(data.days, mappedAt);
    const archiveDays = mapArchiveDays(data.days, mappedAt);

    console.log("Mapped Forecast Data:", JSON.stringify(forecast, null, 2));

    const processedData = {
      forecast,
      uom: data.units || "metric",
      archiveDays,
    };
    weatherCache.set(cacheKey, processedData);

    return processedData;
  } catch (err) {
    console.error(
      "Error fetching Visual Crossing data:",
      sanitizeForecastError(err, API_KEY)
    );
    throw err;
  }
};
