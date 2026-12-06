# Deals feed

`GET /api/deals` returns the latest document in the `dealsFeeds` collection.

`POST /api/deals/feed` replaces that document. See PowAlertClient `docs/deals-feed.md` for the page contract, the 48 hour rule, and this curl:

```bash
curl -sS -X POST "$API/api/deals/feed" \
  -H "Authorization: Bearer $DEALS_FEED_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @deals-expiry.json
```

`DEALS_FEED_TOKEN` must be set or the POST returns 503. The compare is SHA-256 plus `timingSafeEqual`. The body cap is 256 KB. The route allows 10 posts per hour per IP. `generatedAt` on the GET response is the server store time in America/Denver.

Optional deal field `sizeKind` is `"length"`, `"size"`, or `"none"`. Omit it when the shop type is unknown. The page classifies `inStock` itself in that case.

When `inStock` is free text rather than lengths or sizes, the page names what is in at `salePrice` and does not list every higher price. A more expensive variant is "cost more", or "up to $X" for the maximum. Write apparel ranges as "XS to XXL", not "XS-XXL". The $90 colorway stays out of `inStock`.
