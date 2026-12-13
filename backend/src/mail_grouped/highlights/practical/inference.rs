mod grounding;

use serde::Deserialize;

use super::{
    BillHighlight, BillStatus, BookingStatus, HighlightLeg, OrderHighlight, ReservationHighlight,
    ReservationType, TravelHighlight, TravelType, conflicting_minimum,
    fields::{DateValue, MoneyValue, detail, reference, service_number},
};
use crate::mail_grouped::highlights::{
    extract::{
        EventFields, EventHighlight, Evidence, MailHighlight, ShipmentHighlight, ShipmentStatus,
    },
    message_text::{Excerpt, SourceSpan},
    tracking,
};
use grounding::{cues, supported_count, supported_date, supported_money};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    highlight: Option<Proposal>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Claim<T> {
    value: T,
    quote: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Money {
    amount: String,
    currency: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Leg {
    origin: String,
    destination: String,
    departure: Claim<String>,
    arrival: Option<Claim<String>>,
    operator: Option<String>,
    service_number: Option<String>,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Proposal {
    Event {
        title: String,
        start: Claim<String>,
        end: Option<Claim<String>>,
        location: Option<String>,
    },
    Shipment {
        carrier: String,
        status: Claim<ShipmentStatus>,
        tracking_number: Option<String>,
        expected_at: Option<Claim<String>>,
        delivered_at: Option<Claim<String>>,
    },
    Order {
        merchant: String,
        item: Option<String>,
        reference: Option<String>,
        quantity: Option<Claim<u32>>,
        total: Option<Claim<Money>>,
    },
    Bill {
        issuer: String,
        status: Claim<BillStatus>,
        amount: Option<Claim<Money>>,
        minimum: Option<Claim<Money>>,
        due_at: Option<Claim<String>>,
        paid_at: Option<Claim<String>>,
    },
    Reservation {
        reservation_type: Claim<ReservationType>,
        name: String,
        start: Claim<String>,
        end: Option<Claim<String>>,
        location: Option<String>,
        party_size: Option<Claim<u32>>,
        status: Option<Claim<BookingStatus>>,
    },
    Travel {
        travel_type: Claim<TravelType>,
        legs: Vec<Leg>,
        status: Option<Claim<BookingStatus>>,
    },
}

struct Verification<'a> {
    excerpt: &'a Excerpt,
    anchors: Vec<usize>,
}

impl<'a> Verification<'a> {
    fn anchor(&mut self, quote: &str) -> Option<SourceSpan<'a>> {
        if quote.contains("[omitted]") {
            return None;
        }
        let span = self.excerpt.anchor(quote)?;
        if !self.anchors.contains(&span.line) {
            self.anchors.push(span.line);
        }
        Some(span)
    }

    fn literal(
        &mut self,
        value: &str,
        check: impl FnOnce(&str) -> Option<String>,
    ) -> Option<String> {
        self.anchor(value)?;
        check(value)
    }

    fn normalized<T, V>(
        &mut self,
        claim: Claim<T>,
        check: impl FnOnce(T, &str) -> Option<V>,
    ) -> Option<V> {
        self.anchor(&claim.quote)?;
        check(claim.value, &claim.quote)
    }

    fn date(&mut self, claim: Claim<String>) -> Option<DateValue> {
        let span = self.anchor(&claim.quote)?;
        supported_date(&claim.value, &claim.quote, span.after)
    }

    fn role<T>(
        &mut self,
        claim: Claim<T>,
        terms: impl FnOnce(T) -> &'static [&'static str],
    ) -> Option<T>
    where
        T: Copy,
    {
        let span = self.anchor(&claim.quote)?;
        cues(&claim.quote, span.before, span.after, terms(claim.value)).then_some(claim.value)
    }

    fn evidence(mut self) -> Evidence {
        self.anchors.truncate(4);
        self.anchors.sort_unstable();
        Evidence::model(
            self.anchors
                .into_iter()
                .map(|line| {
                    if line == 0 {
                        "subject:0".to_owned()
                    } else {
                        format!("line:{line}")
                    }
                })
                .collect(),
        )
    }
}

// Keep absence distinct from an invalid optional claim. A malformed claim rejects the entire fact.
fn optional<T, V>(value: Option<T>, check: impl FnOnce(T) -> Option<V>) -> Option<Option<V>> {
    match value {
        Some(value) => check(value).map(Some),
        None => Some(None),
    }
}

pub(in crate::mail_grouped::highlights) fn validate(
    excerpt: &Excerpt,
    reply: &str,
) -> Option<MailHighlight> {
    if reply.len() > 5_000 {
        return None;
    }
    let Reply { highlight } = serde_json::from_str(reply).ok()?;
    let mut check = Verification {
        excerpt,
        anchors: Vec::new(),
    };
    match highlight? {
        Proposal::Event {
            title,
            start,
            end,
            location,
        } => {
            let title = check.literal(&title, detail)?;
            let start = check.date(start)?;
            let end = optional(end, |end| check.date(end))?;
            if end.as_ref().is_some_and(|end| !start.before(end)) {
                return None;
            }
            let location = optional(location, |value| check.literal(&value, detail))?;
            Some(MailHighlight::Event(EventHighlight {
                evidence: check.evidence(),
                fields: EventFields {
                    title,
                    start: start.wire,
                    end: end.map(|end| end.wire),
                    location,
                    status: None,
                },
            }))
        }
        Proposal::Order {
            merchant,
            item,
            reference: number,
            quantity,
            total,
        } => {
            let merchant = check.literal(&merchant, detail)?;
            let item = optional(item, |value| check.literal(&value, detail))?;
            let reference = optional(number, |value| check.literal(&value, reference))?;
            if item.is_none() && (reference.is_none() || quantity.is_some()) {
                return None;
            }
            let quantity = optional(quantity, |value| check.normalized(value, supported_count))?;
            let total = optional(total, |value| check.normalized(value, claim_money))?;
            Some(MailHighlight::Order(OrderHighlight {
                evidence: check.evidence(),
                merchant,
                item,
                quantity,
                other_items: None,
                reference,
                status: None,
                total: total.map(|money| money.wire),
            }))
        }
        Proposal::Bill {
            issuer,
            status,
            amount,
            minimum,
            due_at,
            paid_at,
        } => {
            let issuer = check.literal(&issuer, detail)?;
            let status = check.role(status, bill_terms)?;
            let amount = optional(amount, |value| check.normalized(value, claim_money))?;
            let minimum = optional(minimum, |value| check.normalized(value, claim_money))?;
            let due_at = optional(due_at, |value| check.date(value))?;
            let paid_at = optional(paid_at, |value| check.date(value))?;
            let payable = matches!(status, BillStatus::Due | BillStatus::Autopay);
            if (amount.is_none() && (!payable || due_at.is_none()))
                || (payable && paid_at.is_some())
                || (!payable && (due_at.is_some() || minimum.is_some()))
                || (status == BillStatus::Refunded && paid_at.is_some())
                || conflicting_minimum(&amount, &minimum)
            {
                return None;
            }
            Some(MailHighlight::Bill(BillHighlight {
                evidence: check.evidence(),
                issuer,
                status,
                amount: amount.map(|money| money.wire),
                minimum: minimum.map(|money| money.wire),
                due_at: due_at.map(|date| date.wire),
                paid_at: paid_at.map(|date| date.wire),
            }))
        }
        Proposal::Reservation {
            reservation_type,
            name,
            start,
            end,
            location,
            party_size,
            status,
        } => {
            let reservation_type = check.role(reservation_type, reservation_terms)?;
            let name = check.literal(&name, detail)?;
            let start = check.date(start)?;
            let end = optional(end, |value| check.date(value))?;
            if end.as_ref().is_some_and(|end| !start.before(end)) {
                return None;
            }
            let location = optional(location, |value| check.literal(&value, detail))?;
            let party_size =
                optional(party_size, |value| check.normalized(value, supported_count))?;
            let status = optional(status, |value| check.role(value, booking_terms))?;
            Some(MailHighlight::Reservation(ReservationHighlight {
                evidence: check.evidence(),
                reservation_type,
                name,
                start: start.wire,
                end: end.map(|date| date.wire),
                location,
                party_size,
                status,
            }))
        }
        Proposal::Travel {
            travel_type,
            legs,
            status,
        } => travel(check, travel_type, legs, status),
        Proposal::Shipment {
            carrier,
            status,
            tracking_number,
            expected_at,
            delivered_at,
        } => {
            let carrier = check.literal(&carrier, detail)?;
            let status = check.role(status, shipment_terms)?;
            let tracking_number = optional(tracking_number, |value| {
                check.literal(&value, |value| tracking::verified(&carrier, value))
            })?;
            let expected_at = optional(expected_at, |value| check.date(value))?;
            let delivered_at = optional(delivered_at, |value| check.date(value))?;
            if (matches!(status, ShipmentStatus::Delivered) && expected_at.is_some())
                || (!matches!(status, ShipmentStatus::Delivered) && delivered_at.is_some())
            {
                return None;
            }
            Some(MailHighlight::Shipment(ShipmentHighlight {
                evidence: check.evidence(),
                carrier,
                status,
                tracking_number,
                expected_at: expected_at.map(|date| date.wire),
                delivered_at: delivered_at.map(|date| date.wire),
            }))
        }
    }
}

fn travel(
    mut check: Verification<'_>,
    travel_type: Claim<TravelType>,
    legs: Vec<Leg>,
    status: Option<Claim<BookingStatus>>,
) -> Option<MailHighlight> {
    if !(1..=4).contains(&legs.len()) {
        return None;
    }
    let travel_type = check.role(travel_type, travel_terms)?;
    let status = optional(status, |value| check.role(value, booking_terms))?;
    let mut validated: Vec<HighlightLeg> = Vec::new();
    let mut previous: Option<DateValue> = None;
    let mut previous_line = 0;
    for leg in legs {
        let line = check.anchor(&leg.departure.quote)?.line;
        let origin = check.literal(&leg.origin, detail)?;
        let destination = check.literal(&leg.destination, detail)?;
        let departure = check.date(leg.departure)?;
        let arrival = optional(leg.arrival, |value| check.date(value))?;
        if !departure.is_timed()
            || origin.eq_ignore_ascii_case(&destination)
            || line < previous_line
            || arrival
                .as_ref()
                .is_some_and(|arrival| !departure.before(arrival))
            || previous
                .as_ref()
                .is_some_and(|previous| !previous.before(&departure))
            || validated
                .last()
                .is_some_and(|leg| !leg.destination.eq_ignore_ascii_case(&origin))
        {
            return None;
        }
        let operator = optional(leg.operator, |value| check.literal(&value, detail))?;
        let service_number = optional(leg.service_number, |value| {
            check.literal(&value, service_number)
        })?;
        previous = Some(DateValue {
            time: arrival.as_ref().unwrap_or(&departure).time,
            wire: departure.wire.clone(),
        });
        previous_line = line;
        validated.push(HighlightLeg {
            origin,
            destination,
            departure: departure.wire,
            arrival: arrival.map(|date| date.wire),
            operator,
            service_number,
        });
    }
    Some(MailHighlight::Travel(TravelHighlight {
        evidence: check.evidence(),
        travel_type,
        legs: validated,
        status,
    }))
}

fn claim_money(value: Money, quote: &str) -> Option<MoneyValue> {
    supported_money(&value.amount, &value.currency, quote)
}

fn bill_terms(status: BillStatus) -> &'static [&'static str] {
    match status {
        BillStatus::Due => &[
            "due",
            "payable",
            "forfalder",
            "bedes betale",
            "fällig",
            "à régler",
            "vence",
            "vencimiento",
            "pendiente",
            "a pagar",
            "scadenza",
            "te betalen",
        ],
        BillStatus::Paid => &[
            "paid",
            "payment received",
            "betalt",
            "modtaget din betaling",
            "bezahlt",
            "payé",
            "paiement reçu",
            "pagado",
            "recibimos tu pago",
            "pagamento recebido",
            "betaald",
        ],
        BillStatus::Refunded => &[
            "refunded",
            "refunderet",
            "tilbagebetalt",
            "erstattet",
            "remboursé",
            "reembolso",
            "reembolsado",
            "rimborsato",
            "terugbetaald",
        ],
        BillStatus::Autopay => &[
            "automatic payment",
            "autopay",
            "automatisk betaling",
            "automatische zahlung",
            "prélèvement automatique",
            "pago automático",
            "débito automático",
        ],
    }
}

fn reservation_terms(kind: ReservationType) -> &'static [&'static str] {
    match kind {
        ReservationType::Hotel => &[
            "hotel",
            "hôtel",
            "albergo",
            "lodging",
            "overnatning",
            "übernachtung",
            "estancia",
        ],
        ReservationType::Restaurant => &[
            "restaurant",
            "restaurante",
            "ristorante",
            "spisebord",
            "bord",
            "table",
            "mesa",
            "tisch",
            "tafel",
        ],
        ReservationType::Other => &[
            "booking",
            "reservation",
            "réservation",
            "reservierung",
            "bestilling",
            "reserva",
            "prenotazione",
        ],
    }
}

fn booking_terms(status: BookingStatus) -> &'static [&'static str] {
    match status {
        BookingStatus::Pending => &[
            "pending",
            "afventer",
            "ausstehend",
            "en attente",
            "pendiente",
        ],
        BookingStatus::Confirmed => &[
            "confirmed",
            "bekræftet",
            "bekræfter",
            "bestätigt",
            "confirmé",
            "confirmée",
            "confirmada",
            "confirmado",
            "confirmamos",
            "bevestigd",
        ],
        BookingStatus::Changed => &[
            "changed",
            "rescheduled",
            "ændret",
            "geändert",
            "modifié",
            "cambiado",
            "reprogramado",
        ],
        BookingStatus::Cancelled => &[
            "cancelled",
            "canceled",
            "aflyst",
            "annulleret",
            "storniert",
            "annulé",
            "annulée",
            "cancelada",
            "cancelado",
        ],
    }
}

fn travel_terms(kind: TravelType) -> &'static [&'static str] {
    match kind {
        TravelType::Flight => &[
            "flight", "fly", "flyvning", "flug", "vol", "vuelo", "voo", "volo", "vlucht",
        ],
        TravelType::Train => &["train", "tog", "zug", "tren", "trem", "treno", "trein"],
        TravelType::Bus => &[
            "bus",
            "coach",
            "autobus",
            "autobús",
            "ônibus",
            "autocar",
            "autocarro",
        ],
    }
}

fn shipment_terms(status: ShipmentStatus) -> &'static [&'static str] {
    match status {
        ShipmentStatus::Shipped => &[
            "shipped",
            "dispatched",
            "afsendt",
            "versandt",
            "expédié",
            "enviado",
        ],
        ShipmentStatus::InTransit => &[
            "in transit",
            "undervejs",
            "unterwegs",
            "en transit",
            "en tránsito",
        ],
        ShipmentStatus::OutForDelivery => &[
            "out for delivery",
            "ude til levering",
            "in zustellung",
            "en cours de livraison",
            "en reparto",
        ],
        ShipmentStatus::Delivered => &[
            "delivered",
            "leveret",
            "zugestellt",
            "livré",
            "livrée",
            "entregado",
            "entregada",
        ],
    }
}
