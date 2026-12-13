mod fields;
mod inference;

use serde::{Deserialize, Serialize};

use super::{
    candidates::{blocked_commercial, original_lines},
    extract::{Evidence, HighlightDate, MailHighlight},
};
use fields::{Fields, Label, MoneyValue, date, detail, evidence, money, positive_count, reference};
pub(super) use inference::validate as text_fact;

/// An amount of money from the message.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
pub(crate) struct HighlightMoney {
    /// Nonnegative decimal from the source, encoded without a floating-point conversion.
    #[schemars(regex(pattern = r"^(0|[1-9][0-9]{0,11})(\.[0-9]{1,4})?$"))]
    amount: String,
    /// Three-letter currency stated on the same line as the amount.
    #[schemars(regex(pattern = "^[A-Z]{3}$"))]
    currency: String,
}

/// Order progress stated in the message.
#[derive(Clone, Copy, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum OrderStatus {
    Pending,
    Confirmed,
    Processing,
    Shipped,
    Delivered,
    Cancelled,
    Returned,
}

/// A merchant and at least one stated item or order reference.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrderHighlight {
    #[serde(flatten)]
    evidence: Evidence,
    /// Merchant name.
    merchant: String,
    /// Ordered item.
    #[serde(skip_serializing_if = "Option::is_none")]
    item: Option<String>,
    /// Quantity of the item.
    #[serde(skip_serializing_if = "Option::is_none")]
    quantity: Option<u32>,
    /// Number of further items in the order.
    #[serde(skip_serializing_if = "Option::is_none")]
    other_items: Option<u32>,
    /// Order reference.
    #[serde(skip_serializing_if = "Option::is_none")]
    reference: Option<String>,
    /// Order progress.
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<OrderStatus>,
    /// Order total.
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<HighlightMoney>,
}

/// Payment state of a bill.
///
/// - `due`: payment is due.
/// - `paid`: the bill was paid.
/// - `refunded`: the amount was refunded.
/// - `autopay`: the issuer collects the payment automatically.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum BillStatus {
    Due,
    Paid,
    Refunded,
    Autopay,
}

/// An ordinary invoice or receipt with a supported payment role and amount or due date.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BillHighlight {
    #[serde(flatten)]
    evidence: Evidence,
    /// Company or person that issued the bill.
    issuer: String,
    /// Payment state.
    status: BillStatus,
    /// Amount due, paid or refunded.
    #[serde(skip_serializing_if = "Option::is_none")]
    amount: Option<HighlightMoney>,
    /// Minimum payment due. Only for due or autopay bills.
    #[serde(skip_serializing_if = "Option::is_none")]
    minimum: Option<HighlightMoney>,
    /// Due date. Only for due or autopay bills.
    #[serde(skip_serializing_if = "Option::is_none")]
    due_at: Option<HighlightDate>,
    /// Payment date. Only for paid bills.
    #[serde(skip_serializing_if = "Option::is_none")]
    paid_at: Option<HighlightDate>,
}

/// Kind of reservation: a `hotel` stay, a `restaurant` table, or an `other` venue.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum ReservationType {
    Hotel,
    Restaurant,
    Other,
}

/// Booking state stated in the message.
#[derive(Clone, Copy, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum BookingStatus {
    Pending,
    Confirmed,
    Changed,
    Cancelled,
}

/// A dated reservation at a hotel, restaurant, or other venue.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReservationHighlight {
    #[serde(flatten)]
    evidence: Evidence,
    /// Kind of reservation.
    reservation_type: ReservationType,
    /// Venue name.
    name: String,
    /// Start date or date-time, such as the check-in.
    start: HighlightDate,
    /// End date or date-time, such as the check-out.
    #[serde(skip_serializing_if = "Option::is_none")]
    end: Option<HighlightDate>,
    /// Venue location.
    #[serde(skip_serializing_if = "Option::is_none")]
    location: Option<String>,
    /// Number of guests.
    #[serde(skip_serializing_if = "Option::is_none")]
    party_size: Option<u32>,
    /// Booking state.
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<BookingStatus>,
}

/// Mode of travel.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
enum TravelType {
    Flight,
    Train,
    Bus,
}

/// One leg of an itinerary.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
struct HighlightLeg {
    /// Airline or transport operator.
    #[serde(skip_serializing_if = "Option::is_none")]
    operator: Option<String>,
    /// Flight, train or bus number.
    #[serde(skip_serializing_if = "Option::is_none")]
    service_number: Option<String>,
    /// Place of departure.
    origin: String,
    /// Place of arrival.
    destination: String,
    /// Departure date-time.
    departure: HighlightDate,
    /// Arrival date-time.
    #[serde(skip_serializing_if = "Option::is_none")]
    arrival: Option<HighlightDate>,
}

/// One to four explicitly labeled legs in itinerary order.
#[derive(Clone, Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TravelHighlight {
    #[serde(flatten)]
    evidence: Evidence,
    /// Mode of travel.
    travel_type: TravelType,
    /// Legs in itinerary order.
    #[schemars(length(min = 1, max = 4))]
    legs: Vec<HighlightLeg>,
    /// Booking state.
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<BookingStatus>,
}

enum Kind {
    Order,
    Bill,
    Reservation(Option<ReservationType>),
    Travel(Option<TravelType>),
}

impl Kind {
    fn from_subject(subject: &str) -> Option<Self> {
        let subject = subject.trim().to_ascii_lowercase();
        let heading = subject.split([':', '#']).next()?.trim_end();
        Some(match heading {
            "order confirmation" | "your order confirmation" | "order update" => Self::Order,
            "invoice" | "tax invoice" | "receipt" | "payment receipt" | "refund receipt" => {
                Self::Bill
            }
            "hotel booking"
            | "hotel reservation"
            | "hotel booking confirmation"
            | "hotel reservation confirmation" => Self::Reservation(Some(ReservationType::Hotel)),
            "restaurant booking"
            | "restaurant reservation"
            | "restaurant booking confirmation"
            | "restaurant reservation confirmation" => {
                Self::Reservation(Some(ReservationType::Restaurant))
            }
            "booking confirmation" | "reservation confirmation" => Self::Reservation(None),
            "flight confirmation"
            | "flight itinerary"
            | "flight reservation"
            | "flight booking"
            | "flight booking confirmation" => Self::Travel(Some(TravelType::Flight)),
            "train confirmation"
            | "train itinerary"
            | "train reservation"
            | "train booking"
            | "train booking confirmation" => Self::Travel(Some(TravelType::Train)),
            "bus confirmation"
            | "bus itinerary"
            | "bus reservation"
            | "bus booking"
            | "bus booking confirmation" => Self::Travel(Some(TravelType::Bus)),
            "travel confirmation" | "travel itinerary" => Self::Travel(None),
            _ => return None,
        })
    }
}

/// Extract one practical fact from a recognized heading and explicit labels in cached text.
pub(super) fn from_mail(subject: &str, text: &str) -> Option<MailHighlight> {
    let kind = Kind::from_subject(subject)?;
    if subject.chars().any(char::is_control)
        || text.contains('\0')
        || text.lines().nth(100).is_some()
        || blocked_commercial(subject)
        || blocked_commercial(text)
    {
        return None;
    }
    let lines: Vec<_> = original_lines(text).filter_map(Label::read).collect();
    let fields = Fields::new(&lines);
    match kind {
        Kind::Order => order(fields).map(MailHighlight::Order),
        Kind::Bill => bill(fields).map(MailHighlight::Bill),
        Kind::Reservation(kind) => reservation(fields, kind).map(MailHighlight::Reservation),
        Kind::Travel(kind) => travel(fields, kind).map(MailHighlight::Travel),
    }
}

fn order(mut fields: Fields<'_, '_>) -> Option<OrderHighlight> {
    let merchant = fields.get(&["merchant", "seller", "sold by"], detail)??;
    let item = fields.get(&["item", "order item", "product"], detail)?;
    let reference = fields.get(
        &[
            "order number",
            "order reference",
            "order no",
            "order no.",
            "order #",
        ],
        reference,
    )?;
    if item.is_none() && reference.is_none() {
        return None;
    }
    let quantity = fields.get(&["quantity", "item quantity"], positive_count)?;
    let other_items = fields.get(&["other items", "additional items"], positive_count)?;
    if item.is_none() && (quantity.is_some() || other_items.is_some()) {
        return None;
    }
    let total = fields.get(&["order total", "total", "grand total"], money)?;
    let status = fields.get(&["order status", "status"], |value| {
        Some(match value.to_ascii_lowercase().as_str() {
            "pending" => OrderStatus::Pending,
            "confirmed" => OrderStatus::Confirmed,
            "processing" => OrderStatus::Processing,
            "shipped" => OrderStatus::Shipped,
            "delivered" => OrderStatus::Delivered,
            "cancelled" | "canceled" => OrderStatus::Cancelled,
            "returned" => OrderStatus::Returned,
            _ => return None,
        })
    })?;
    Some(OrderHighlight {
        evidence: fields.evidence(),
        merchant,
        item,
        quantity,
        other_items,
        reference,
        status,
        total: total.map(|value| value.wire),
    })
}

fn bill(mut fields: Fields<'_, '_>) -> Option<BillHighlight> {
    use BillStatus::{Autopay, Due, Paid, Refunded};
    let issuer = fields.get(&["issuer", "merchant", "issued by", "billed by"], detail)??;
    let status = fields.get(&["payment status", "invoice status", "status"], |value| {
        Some(match value.to_ascii_lowercase().as_str() {
            "due" | "unpaid" | "past due" => Due,
            "paid" => Paid,
            "refunded" => Refunded,
            "autopay" | "automatic payment" => Autopay,
            _ => return None,
        })
    })?;
    let (amount, amount_role) = fields
        .named(
            &[
                "amount",
                "total",
                "invoice total",
                "amount due",
                "total due",
                "total payment due",
                "amount paid",
                "total paid",
                "amount refunded",
                "refund amount",
            ],
            |label, value| {
                let role = match label {
                    "amount due" | "total due" | "total payment due" => Some(Due),
                    "amount paid" | "total paid" => Some(Paid),
                    "amount refunded" | "refund amount" => Some(Refunded),
                    _ => None,
                };
                Some((money(value)?, role))
            },
        )?
        .map_or((None, None), |(amount, role)| (Some(amount), role));
    let due_at = fields.get(&["due date", "payment due", "payment due date"], date)?;
    let paid_at = fields.get(&["paid at", "paid on", "date paid"], date)?;
    let minimum = fields.get(
        &["minimum due", "minimum payment", "minimum payment due"],
        money,
    )?;
    let status = status.or(amount_role).or(match (&due_at, &paid_at) {
        (Some(_), None) => Some(Due),
        (None, Some(_)) => Some(Paid),
        _ => None,
    })?;
    let payable = matches!(status, Due | Autopay);
    if amount_role.is_some_and(|role| role != status && !(role == Due && status == Autopay))
        || (amount.is_none() && (!payable || due_at.is_none()))
        || (payable && paid_at.is_some())
        || (!payable && (due_at.is_some() || minimum.is_some()))
        || (status == Refunded && paid_at.is_some())
        || conflicting_minimum(&amount, &minimum)
    {
        return None;
    }
    Some(BillHighlight {
        evidence: fields.evidence(),
        issuer,
        status,
        amount: amount.map(|value| value.wire),
        minimum: minimum.map(|value| value.wire),
        due_at: due_at.map(|value| value.wire),
        paid_at: paid_at.map(|value| value.wire),
    })
}

fn conflicting_minimum(amount: &Option<MoneyValue>, minimum: &Option<MoneyValue>) -> bool {
    amount
        .as_ref()
        .zip(minimum.as_ref())
        .is_some_and(|(amount, minimum)| {
            amount.wire.currency != minimum.wire.currency || amount.units < minimum.units
        })
}

fn booking_status(value: &str) -> Option<BookingStatus> {
    Some(match value.to_ascii_lowercase().as_str() {
        "pending" => BookingStatus::Pending,
        "confirmed" => BookingStatus::Confirmed,
        "changed" => BookingStatus::Changed,
        "cancelled" | "canceled" => BookingStatus::Cancelled,
        _ => return None,
    })
}

fn reservation(
    mut fields: Fields<'_, '_>,
    subject_type: Option<ReservationType>,
) -> Option<ReservationHighlight> {
    let labeled_type = fields.get(&["reservation type", "booking type"], |value| {
        Some(match value.to_ascii_lowercase().as_str() {
            "hotel" => ReservationType::Hotel,
            "restaurant" => ReservationType::Restaurant,
            "other" => ReservationType::Other,
            _ => return None,
        })
    })?;
    let (name, venue_type) = fields.named(
        &[
            "hotel",
            "restaurant",
            "venue",
            "property",
            "reservation name",
        ],
        |label, value| {
            let kind = match label {
                "hotel" | "property" => Some(ReservationType::Hotel),
                "restaurant" => Some(ReservationType::Restaurant),
                _ => None,
            };
            Some((detail(value)?, kind))
        },
    )??;
    let reservation_type = subject_type
        .or(labeled_type)
        .or(venue_type)
        .unwrap_or(ReservationType::Other);
    if [subject_type, labeled_type, venue_type]
        .into_iter()
        .flatten()
        .any(|kind| kind != reservation_type)
    {
        return None;
    }
    let start = fields.get(
        &[
            "check-in",
            "check in",
            "start",
            "reservation date",
            "reservation time",
        ],
        date,
    )??;
    let end = fields.get(&["check-out", "check out", "end"], date)?;
    if end.as_ref().is_some_and(|end| !start.before(end)) {
        return None;
    }
    let location = fields.get(
        &["location", "venue address", "property address", "address"],
        detail,
    )?;
    let party_size = fields.get(
        &["party size", "guests", "number of guests"],
        positive_count,
    )?;
    let status = fields.get(
        &["reservation status", "booking status", "status"],
        booking_status,
    )?;
    Some(ReservationHighlight {
        evidence: fields.evidence(),
        reservation_type,
        name,
        start: start.wire,
        end: end.map(|value| value.wire),
        location,
        party_size,
        status,
    })
}

const DEPARTURE: &[&str] = &["departure", "departure time", "departs"];
const ARRIVAL: &[&str] = &["arrival", "arrival time", "arrives"];
const ORIGIN: &[&str] = &[
    "origin",
    "from",
    "departure airport",
    "departure station",
    "departure stop",
];
const DESTINATION: &[&str] = &[
    "destination",
    "to",
    "arrival airport",
    "arrival station",
    "arrival stop",
];
const OPERATOR: &[&str] = &["operator", "airline", "carrier"];
const SERVICE: &[&str] = &[
    "service number",
    "flight number",
    "train number",
    "bus number",
];
const TRAVEL_STATUS: &[&str] = &[
    "reservation status",
    "booking status",
    "travel status",
    "status",
];

fn travel(mut fields: Fields<'_, '_>, subject_type: Option<TravelType>) -> Option<TravelHighlight> {
    let labeled_type = fields.get(&["travel type", "transport type"], |value| {
        Some(match value.to_ascii_lowercase().as_str() {
            "flight" => TravelType::Flight,
            "train" => TravelType::Train,
            "bus" => TravelType::Bus,
            _ => return None,
        })
    })?;
    let travel_type = subject_type.or(labeled_type)?;
    if labeled_type.is_some_and(|kind| kind != travel_type) {
        return None;
    }
    let mut sections = Vec::new();
    for (index, label) in fields.lines.iter().enumerate() {
        if label.key == "leg" || label.key.starts_with("leg ") {
            if sections.len() == 4
                || label.key != format!("leg {}", sections.len() + 1)
                || !label.value.is_empty()
            {
                return None;
            }
            sections.push(index);
        }
    }
    let (header, spans) = if let Some(&first) = sections.first() {
        let header = &fields.lines[..first];
        if header.iter().any(|label| {
            [DEPARTURE, ARRIVAL, ORIGIN, DESTINATION, OPERATOR, SERVICE]
                .iter()
                .any(|keys| keys.contains(&label.key.as_str()))
        }) || fields.lines[first..]
            .iter()
            .any(|label| TRAVEL_STATUS.contains(&label.key.as_str()))
        {
            return None;
        }
        sections.push(fields.lines.len());
        let spans = sections
            .windows(2)
            .map(|pair| &fields.lines[pair[0] + 1..pair[1]])
            .collect();
        (header, spans)
    } else {
        (fields.lines, vec![fields.lines])
    };
    let status = Fields::new(header).get(TRAVEL_STATUS, booking_status)?;
    let expected_service = match travel_type {
        TravelType::Flight => "flight number",
        TravelType::Train => "train number",
        TravelType::Bus => "bus number",
    };
    let mut legs = Vec::new();
    let mut anchors = Vec::new();
    let mut previous: Option<fields::Time> = None;
    for lines in spans {
        let mut leg = Fields::new(lines);
        let departure = leg.get(DEPARTURE, date)??;
        let arrival = leg.get(ARRIVAL, date)?;
        if !departure.is_timed()
            || arrival
                .as_ref()
                .is_some_and(|arrival| !departure.before(arrival))
            || previous
                .as_ref()
                .is_some_and(|previous| !previous.before(&departure.time))
        {
            return None;
        }
        let origin = leg.get(ORIGIN, detail)??;
        let destination = leg.get(DESTINATION, detail)??;
        if origin.to_lowercase() == destination.to_lowercase() {
            return None;
        }
        let operator = leg.get(OPERATOR, detail)?;
        let service_number = leg.named(SERVICE, |label, value| {
            (label == "service number" || label == expected_service)
                .then(|| fields::service_number(value))
                .flatten()
        })?;
        anchors.push(leg.first_anchor()?);
        previous = Some(arrival.as_ref().unwrap_or(&departure).time);
        legs.push(HighlightLeg {
            operator,
            service_number,
            origin,
            destination,
            departure: departure.wire,
            arrival: arrival.map(|value| value.wire),
        });
    }
    Some(TravelHighlight {
        evidence: evidence(anchors),
        travel_type,
        legs,
        status,
    })
}
