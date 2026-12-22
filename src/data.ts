/** Static reference data. Airports are real; the airline, schedule and prices are fictional. */

export interface Airport { code: string; city: string; name: string; country: string; tz: string; lat: number; lon: number }

const a = (code: string, city: string, name: string, country: string, tz: string, lat: number, lon: number): Airport =>
  ({ code, city, name, country, tz, lat, lon });
const IST = "Asia/Kolkata";

export const AIRPORTS: Airport[] = [
  a("DEL", "Delhi", "Indira Gandhi International", "IN", IST, 28.556, 77.100),
  a("BOM", "Mumbai", "Chhatrapati Shivaji Maharaj International", "IN", IST, 19.089, 72.868),
  a("BLR", "Bengaluru", "Kempegowda International", "IN", IST, 13.198, 77.706),
  a("MAA", "Chennai", "Chennai International", "IN", IST, 12.990, 80.169),
  a("HYD", "Hyderabad", "Rajiv Gandhi International", "IN", IST, 17.240, 78.429),
  a("CCU", "Kolkata", "Netaji Subhas Chandra Bose International", "IN", IST, 22.655, 88.447),
  a("GOI", "Goa", "Dabolim", "IN", IST, 15.381, 73.831),
  a("PNQ", "Pune", "Pune International", "IN", IST, 18.582, 73.920),
  a("COK", "Kochi", "Cochin International", "IN", IST, 10.152, 76.402),
  a("AMD", "Ahmedabad", "Sardar Vallabhbhai Patel International", "IN", IST, 23.077, 72.635),
  a("JAI", "Jaipur", "Jaipur International", "IN", IST, 26.824, 75.812),
  a("LKO", "Lucknow", "Chaudhary Charan Singh International", "IN", IST, 26.761, 80.889),
  a("GAU", "Guwahati", "Lokpriya Gopinath Bordoloi International", "IN", IST, 26.106, 91.586),
  a("VTZ", "Visakhapatnam", "Visakhapatnam", "IN", IST, 17.721, 83.224),
  a("BBI", "Bhubaneswar", "Biju Patnaik International", "IN", IST, 20.244, 85.818),
  a("PAT", "Patna", "Jay Prakash Narayan", "IN", IST, 25.591, 85.088),
  a("VNS", "Varanasi", "Lal Bahadur Shastri International", "IN", IST, 25.452, 82.859),
  a("IXR", "Ranchi", "Birsa Munda", "IN", IST, 23.314, 85.321),
  a("RPR", "Raipur", "Swami Vivekananda", "IN", IST, 21.180, 81.739),
  a("NAG", "Nagpur", "Dr. Babasaheb Ambedkar International", "IN", IST, 21.092, 79.047),
  a("IDR", "Indore", "Devi Ahilya Bai Holkar", "IN", IST, 22.722, 75.801),
  a("BHO", "Bhopal", "Raja Bhoj", "IN", IST, 23.287, 77.337),
  a("BDQ", "Vadodara", "Vadodara", "IN", IST, 22.336, 73.226),
  a("UDR", "Udaipur", "Maharana Pratap", "IN", IST, 24.618, 73.896),
  a("IXC", "Chandigarh", "Shaheed Bhagat Singh International", "IN", IST, 30.673, 76.788),
  a("ATQ", "Amritsar", "Sri Guru Ram Dass Jee International", "IN", IST, 31.710, 74.797),
  a("SXR", "Srinagar", "Sheikh ul-Alam International", "IN", IST, 33.987, 74.774),
  a("DED", "Dehradun", "Jolly Grant", "IN", IST, 30.190, 78.180),
  a("TRV", "Thiruvananthapuram", "Thiruvananthapuram International", "IN", IST, 8.482, 76.920),
  a("CJB", "Coimbatore", "Coimbatore International", "IN", IST, 11.030, 77.043),
  a("IXE", "Mangaluru", "Mangaluru International", "IN", IST, 12.961, 74.890),
  a("IXM", "Madurai", "Madurai", "IN", IST, 9.835, 78.093),
  // Abroad: known to the schedule, but not on sale unless the engine is started with { abroad: true }.
  a("DXB", "Dubai", "Dubai International", "AE", "Asia/Dubai", 25.253, 55.364),
  a("SIN", "Singapore", "Changi", "SG", "Asia/Singapore", 1.350, 103.994),
  a("BKK", "Bangkok", "Suvarnabhumi", "TH", "Asia/Bangkok", 13.681, 100.747),
  a("LHR", "London", "Heathrow", "GB", "Europe/London", 51.471, -0.462),
  a("CDG", "Paris", "Charles de Gaulle", "FR", "Europe/Paris", 49.013, 2.550),
  a("JFK", "New York", "John F. Kennedy International", "US", "America/New_York", 40.640, -73.779),
  a("HND", "Tokyo", "Haneda", "JP", "Asia/Tokyo", 35.552, 139.780),
];
export const AIRPORT = new Map(AIRPORTS.map((x) => [x.code, x]));

export const CABINS = ["economy", "premium_economy", "business"] as const;
export type Cabin = (typeof CABINS)[number];
export const FARES = ["saver", "flex"] as const;
export type Fare = (typeof FARES)[number];

/** layout: letters in column order, a space marks an aisle. */
export interface CabinLayout { cabin: Cabin; from: number; to: number; layout: string }
export interface Aircraft { name: string; cabins: CabinLayout[]; exitRows: number[] }

export const AIRCRAFT = {
  AT76: { name: "ATR 72-600", exitRows: [1], cabins: [{ cabin: "economy", from: 1, to: 18, layout: "AB CD" }] },
  A320: { name: "Airbus A320neo", exitRows: [12, 13], cabins: [
    { cabin: "business", from: 1, to: 2, layout: "AC DF" },
    { cabin: "economy", from: 3, to: 30, layout: "ABC DEF" } ] },
  B789: { name: "Boeing 787-9", exitRows: [20, 31], cabins: [
    { cabin: "business", from: 1, to: 7, layout: "A DG K" },
    { cabin: "premium_economy", from: 10, to: 13, layout: "AC DEF HK" },
    { cabin: "economy", from: 20, to: 42, layout: "ABC DEF GHK" } ] },
} satisfies Record<string, Aircraft>;
export type AircraftCode = keyof typeof AIRCRAFT;

export const FARE_RULES = {
  saver: {
    name: "Saver", price_multiplier: 1, checked_bag_kg: { economy: 15, premium_economy: 25, business: 35 }, cabin_bag_kg: 7,
    change_fee_inr: 3000, residual_on_change: "forfeited",
    cancel_fee_pct: { over_24h: 50, under_24h: 100 }, free_standard_seat: false,
  },
  flex: {
    name: "Flex", price_multiplier: 1.3, checked_bag_kg: { economy: 25, premium_economy: 35, business: 45 }, cabin_bag_kg: 7,
    change_fee_inr: 0, residual_on_change: "refunded",
    cancel_fee_pct: { over_24h: 10, under_24h: 25 }, free_standard_seat: true,
  },
} as const;

export interface Service { code: string; name: string; category: "baggage" | "meal" | "assistance" | "comfort"; price_inr: number }
const s = (code: string, name: string, category: Service["category"], price_inr: number): Service => ({ code, name, category, price_inr });
/** Meal and assistance codes are the standard industry SSR (Special Service Request) codes. */
export const SERVICES: Service[] = [
  s("XBAG10", "Extra checked baggage, 10 kg", "baggage", 3500),
  s("XBAG20", "Extra checked baggage, 20 kg", "baggage", 6500),
  s("AVML", "Asian vegetarian meal", "meal", 400),
  s("VGML", "Vegan meal", "meal", 400),
  s("VJML", "Jain meal", "meal", 400),
  s("MOML", "Halal meal", "meal", 450),
  s("DBML", "Diabetic meal", "meal", 400),
  s("GFML", "Gluten-intolerant meal", "meal", 450),
  s("CHML", "Child meal", "meal", 350),
  s("WCHR", "Wheelchair to the aircraft door (can manage steps)", "assistance", 0),
  s("WCHS", "Wheelchair, cannot manage steps", "assistance", 0),
  s("WCHC", "Wheelchair to the seat (cannot walk)", "assistance", 0),
  s("BLND", "Assistance for a blind or low-vision passenger", "assistance", 0),
  s("DEAF", "Assistance for a deaf or hard-of-hearing passenger", "assistance", 0),
  s("PRIO", "Priority check-in and boarding", "comfort", 600),
];
export const SERVICE = new Map(SERVICES.map((x) => [x.code, x]));

export const GLOSSARY: Record<string, string> = {
  PNR: "Passenger Name Record. The 6-character booking reference that identifies one reservation.",
  "E-ticket": "The proof of payment and right to travel. One 13-digit number per passenger, separate from the PNR.",
  Segment: "One flight (one take-off and landing) inside an itinerary. A one-stop trip has two segments.",
  "Hold": "Seats reserved for a short time before payment. An unpaid hold expires and its seats go back on sale.",
  "Fare family": "A bundle of price plus rules (baggage, changes, refunds). Here: Saver and Flex.",
  SSR: "Special Service Request. A 4-letter code such as WCHR (wheelchair) or VGML (vegan meal) attached to a passenger.",
  APIS: "Advance Passenger Information System. Passport details airlines collect for international travel.",
  Ancillary: "Anything sold on top of the fare: seats, baggage, meals, priority boarding.",
  "Load factor": "The share of seats on a flight that are sold.",
  Overbooking: "Selling more seats than exist. This server never does it.",
};

export const POLICIES = {
  hold_minutes: 15, max_passengers: 9, sales_close_minutes: 60, sales_open_days: 330,
  checkin_opens_hours: 48, checkin_closes_minutes: 60,
  min_connection_minutes: { domestic: 60, international: 90 },
  passport_validity_months: 6, free_cancellation: "Within 24 hours of booking, if departure is at least 7 days after booking",
  retention_days: 7,
} as const;
