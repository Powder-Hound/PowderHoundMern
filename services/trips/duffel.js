import { randomUUID } from 'node:crypto';
import { mockProperties } from '../../data/trips/stays.mock.v1.js';

export class StayError extends Error {
  constructor(status, code, quote) {
    super(code);
    this.status = status;
    this.code = code;
    this.quote = quote;
  }
}

export class DuffelStaysAdapter {
  search() { throw new StayError(503, 'stays_unavailable'); }
  rates() { throw new StayError(503, 'stays_unavailable'); }
  quote() { throw new StayError(503, 'stays_unavailable'); }
  book() { throw new StayError(503, 'stays_unavailable'); }
  cancel() { throw new StayError(503, 'stays_unavailable'); }
  getBooking() { throw new StayError(503, 'stays_unavailable'); }
}

const radians = (degrees) => degrees * Math.PI / 180;
function distanceKm([aLat, aLon], [bLat, bLon]) {
  const h = Math.sin(radians(bLat - aLat) / 2) ** 2 +
    Math.cos(radians(aLat)) * Math.cos(radians(bLat)) * Math.sin(radians(bLon - aLon) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(h, 1)));
}

const quoteLifetime = 5 * 60_000;
const rateLifetime = 30 * 60_000;

export class MockDuffelStaysAdapter extends DuffelStaysAdapter {
  #results = new Map();
  #rates = new Map();
  #quotes = new Map();
  #attempts = new Map();
  #bookings = new Map();
  #bookedQuotes = new Set();

  constructor({ now = Date.now, currentTerms = (rate) => rate, properties = mockProperties } = {}) {
    super();
    this.now = now;
    this.currentTerms = currentTerms;
    this.properties = properties;
  }

  search({ coordinates, radiusKm, checkIn, checkOut, adults, rooms }) {
    for (const map of [this.#results, this.#rates, this.#quotes]) {
      for (const [id, entry] of map) {
        const expiry = entry.expires ?? Date.parse(entry.quote.expires_at) + rateLifetime;
        if (expiry <= this.now()) map.delete(id);
      }
    }
    if (this.#results.size >= 1000 || rooms > adults || adults > rooms * 2) return [];
    return this.properties.filter((property) => distanceKm(coordinates, property.coordinates) <= radiusKm)
      .map((property) => {
        const id = `srs_${randomUUID()}`;
        const result = {
          id, accommodation: { id: property.id, name: property.name },
          check_in_date: checkIn, check_out_date: checkOut, rooms, guests: adults,
        };
        const nights = (Date.parse(checkOut) - Date.parse(checkIn)) / 86_400_000;
        const expires = this.now() + rateLifetime;
        const rates = property.rooms.flatMap((room) => room.rates.map((fixture) => {
          const rate = {
            id: `rat_${randomUUID()}`, room_name: room.name,
            total_amount: (Number(fixture.total_amount) * nights * rooms).toFixed(2),
            total_currency: fixture.total_currency, payment_type: 'balance',
            cancellation_timeline: [],
          };
          this.#rates.set(rate.id, { result, rate, expires });
          return rate;
        }));
        this.#results.set(id, { rates, expires });
        return { ...result, rates: this.rates(id) };
      });
  }

  rates(searchResultId) {
    const result = this.#results.get(searchResultId);
    if (!result || result.expires <= this.now()) throw new StayError(404, 'search_result_unavailable');
    return structuredClone(result.rates);
  }

  quote(rateId) {
    const offer = this.#rates.get(rateId);
    if (!offer || offer.expires <= this.now()) throw new StayError(404, 'rate_unavailable');
    if (this.#quotes.size >= 3000) throw new StayError(503, 'mock_quote_capacity');
    const terms = this.currentTerms(structuredClone(offer.rate));
    const quote = {
      id: `quo_${randomUUID()}`, rate_id: rateId,
      accommodation: offer.result.accommodation,
      check_in_date: offer.result.check_in_date, check_out_date: offer.result.check_out_date,
      rooms: offer.result.rooms, guests: offer.result.guests,
      expires_at: new Date(this.now() + quoteLifetime).toISOString(),
      ...this.#reviewTerms(terms),
    };
    this.#quotes.set(quote.id, { quote, rate: offer.rate });
    return structuredClone(quote);
  }

  #reviewTerms(rate) {
    return {
      total_amount: rate.total_amount, total_currency: rate.total_currency,
      payment_type: rate.payment_type, cancellation_timeline: rate.cancellation_timeline,
    };
  }

  book({ quoteId, confirm, guest, idempotencyKey = quoteId }) {
    if (confirm !== true || !isSyntheticGuest(guest)) throw new StayError(400, 'confirmation_required');
    const prior = this.#attempts.get(idempotencyKey);
    if (prior) {
      if (prior.quoteId !== quoteId) throw new StayError(409, 'idempotency_conflict');
      return this.getBooking(prior.bookingId);
    }
    const entry = this.#quotes.get(quoteId);
    if (!entry) throw new StayError(404, 'quote_unavailable');
    if (this.#bookedQuotes.has(quoteId)) throw new StayError(409, 'quote_already_booked');
    if (entry.replaced) throw new StayError(409, entry.reason, entry.replaced);
    const { quote, rate } = entry;
    const expired = Date.parse(quote.expires_at) <= this.now();
    const terms = this.#reviewTerms(this.currentTerms(structuredClone(rate)));
    if (expired || JSON.stringify(terms) !== JSON.stringify(this.#reviewTerms(quote))) {
      entry.reason = expired ? 'quote_expired' : 'quote_changed';
      const offer = this.#rates.get(rate.id);
      if (offer && offer.expires > this.now()) entry.replaced = this.quote(rate.id);
      throw new StayError(409, entry.reason, entry.replaced && structuredClone(entry.replaced));
    }

    if (this.#bookings.size >= 1000) throw new StayError(503, 'mock_booking_capacity');
    const booking = {
      ...quote, id: `boo_${randomUUID()}`, quote_id: quoteId, status: 'confirmed',
      confirmed_at: new Date(this.now()).toISOString(),
    };
    this.#bookedQuotes.add(quoteId);
    this.#attempts.set(idempotencyKey, { quoteId, bookingId: booking.id });
    this.#bookings.set(booking.id, booking);
    return structuredClone(booking);
  }

  getBooking(id) {
    const booking = this.#bookings.get(id);
    if (!booking) throw new StayError(404, 'booking_unavailable');
    return structuredClone(booking);
  }

  cancel(id) {
    const booking = this.getBooking(id);
    booking.status = 'cancelled';
    this.#bookings.set(id, booking);
    return structuredClone(booking);
  }
}

export function isSyntheticGuest(guest) {
  // The client sends an explicit fixture marker. Guest fields are never persisted.
  return guest?.synthetic === true ||
    (guest?.firstName === 'Sample' && guest?.lastName === 'Skier' && guest?.email === 'sample@example.com');
}

export function assertNoLiveDuffelToken(env) {
  if (env.DUFFEL_ACCESS_TOKEN?.trim().startsWith('duffel_live_')) {
    throw new Error('Live Duffel tokens are disabled.');
  }
}

export class TestDuffelStaysAdapter extends DuffelStaysAdapter {
  constructor(env) {
    super();
    assertNoLiveDuffelToken(env);
    if (env.DUFFEL_MODE !== 'test' || !/^duffel_test_\S+$/.test(env.DUFFEL_ACCESS_TOKEN ?? '')) {
      throw new Error('Duffel test mode requires a test token.');
    }
  }
}
