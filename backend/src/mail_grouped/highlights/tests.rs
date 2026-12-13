use super::*;

#[test]
fn text_inference_materializes_other_supported_kinds_without_local_fields() {
    use serde_json::json;

    let samples = [
        (
            "Neues vom Lesekreis",
            "Der Lesekreis Nord trifft sich im Rosenpark am 23. Dezember 2026 um 08:15.",
            json!({"kind":"event","title":"Lesekreis Nord","location":"Rosenpark",
                "start":{"value":"2026-12-23T08:15:00","quote":"am 23. Dezember 2026 um 08:15"}}),
        ),
        (
            "Un petit mot",
            "Atelier Bleu prépare votre carnet vert sous la référence AB-9301 pour 39,90 EUR.",
            json!({"kind":"order","merchant":"Atelier Bleu","item":"carnet vert","reference":"AB-9301",
                "total":{"value":{"amount":"39.90","currency":"EUR"},"quote":"39,90 EUR"}}),
        ),
        (
            "Quand tu partiras",
            "Tu tren sale de Madrid hacia Sevilla el 14 de diciembre de 2026 a las 11:15+01:00 y llega el 14 de diciembre de 2026 a las 13:15+01:00.",
            json!({"kind":"travel","travelType":{"value":"train","quote":"Tu tren"},"legs":[{
                "origin":"Madrid","destination":"Sevilla",
                "departure":{"value":"2026-12-14T11:15:00+01:00","quote":"sale de Madrid hacia Sevilla el 14 de diciembre de 2026 a las 11:15+01:00"},
                "arrival":{"value":"2026-12-14T13:15:00+01:00","quote":"llega el 14 de diciembre de 2026 a las 13:15+01:00"}
            }]}),
        ),
        (
            "Snart fremme",
            "Din pakke er på vej. UPS har afsendt pakken med sporingsnummer 1Z999AA10123456784.",
            json!({"kind":"shipment","carrier":"UPS","status":{"value":"Shipped","quote":"afsendt"},
                "trackingNumber":"1Z999AA10123456784"}),
        ),
    ];
    for (subject, body, proposal) in samples {
        assert!(facts(subject, body, vec![], vec![]).is_empty());
        let excerpt = message_text::Excerpt::from_mail(subject, body).unwrap();
        let materialized =
            practical::text_fact(&excerpt, &json!({"highlight": proposal}).to_string());
        let result = serde_json::to_value(materialized).unwrap();
        assert_eq!(result["kind"], proposal["kind"], "{subject}");
        assert_eq!(result["source"], "ai");
    }
    let excerpt = message_text::Excerpt::from_mail(
        "Biblioteket",
        "Vi mødes i biblioteket den 18. december 2026 kl. 08:15 PM.",
    )
    .unwrap();
    let claim = json!({"highlight":{
        "kind":"event","title":"biblioteket",
        "start":{"value":"2026-12-18T08:15","quote":"den 18. december 2026 kl. 08:15"}
    }});
    assert!(practical::text_fact(&excerpt, &claim.to_string()).is_none());
}

#[test]
fn calendar_events_anchor_source_lines_and_use_icalendar_status_values() {
    use serde_json::json;

    let event = |anchor: &str, title: &str, iso: &str, status: &str| {
        json!({"kind":"event","source":"calendar","confidence":"confirmed-source",
            "evidence":[anchor],"title":title,"start":{"iso":iso},"status":status})
    };
    // A folded line and a blank line separate source lines from unfolded content lines.
    let text = "BEGIN:VCALENDAR\nVERSION:2.0\nMETHOD:PUBLISH\nBEGIN:VEVENT\n\
        DTSTART:20261210T133000Z\nSUMMARY:Re\n view\nSTATUS:TENTATIVE\nEND:VEVENT\n\n\
        BEGIN:VEVENT\nDTSTART;VALUE=DATE:20261211\nSUMMARY:Fixture planning\nSTATUS:confirmed\n\
        END:VEVENT\nEND:VCALENDAR\n";
    assert_eq!(
        serde_json::to_value(facts("Team calendar", text, vec![], vec![])).unwrap(),
        json!([
            event("line:4", "Review", "2026-12-10T13:30:00Z", "TENTATIVE"),
            event("line:11", "Fixture planning", "2026-12-11", "CONFIRMED"),
        ])
    );

    let part = |method: &str, status: &str| {
        format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{method}BEGIN:VEVENT\r\nDTSTART:20261212T090000Z\r\n\
             SUMMARY:Fixture sync\r\n{status}END:VEVENT\r\nEND:VCALENDAR\r\n"
        )
        .into_bytes()
    };
    for (method, status) in [
        ("METHOD:CANCEL\r\n", "STATUS:CONFIRMED\r\n"),
        ("", "STATUS:Cancelled\r\n"),
    ] {
        assert_eq!(
            serde_json::to_value(facts(
                "Team calendar",
                "See the invitation.",
                vec![],
                vec![(2, part(method, status))]
            ))
            .unwrap(),
            json!([event(
                "ical:32",
                "Fixture sync",
                "2026-12-12T09:00:00Z",
                "CANCELLED"
            )]),
            "{method}{status}"
        );
    }
}

#[test]
fn practical_highlights_reject_ambiguous_or_incomplete_labeled_evidence() {
    let order = "Merchant: Fixture Market\nItem: Notebook";
    let bill = "Issuer: Fixture Market\n";
    let hotel = "Hotel: Fixture Hotel\nCheck-in: 2026-12-10";
    let flight = "From: CPH\nTo: AMS\nDeparture: 2026-12-10T09:00+01:00";
    let cases = [
        ("Order confirmation", "Merchant: Fixture Market".into()),
        (
            "Order confirmation",
            "Item: Notebook\nSeller: <b>Fixture</b>".into(),
        ),
        (
            "Order confirmation",
            "Merchant: https://example.invalid\nItem: Notebook".into(),
        ),
        (
            "Order confirmation",
            "Merchant: Fixture\n> Item: Notebook".into(),
        ),
        ("Fwd: Order confirmation", order.into()),
        (
            "Order confirmation",
            format!("{order}\nSeller: Other Merchant"),
        ),
        ("Order confirmation", format!("{order}\nQuantity: 2 or 3")),
        (
            "Order confirmation",
            format!("{order}\nOrder no: 1234\nOrder number: 1234-5678-9876-1234"),
        ),
        (
            "Order confirmation",
            format!("{order}\nSecurity-code: 874567"),
        ),
        (
            "Order confirmation",
            format!("{order}\n{}", "_".repeat(TEXT_CHARS)),
        ),
        (
            "Order confirmation",
            format!("{order}\n{}", "ignored\n".repeat(99)),
        ),
        ("Order confirmation", format!("{order}\n\0")),
        ("Invoice", format!("{bill}Total: DKK 100.00")),
        (
            "Invoice",
            format!("{bill}Total: DKK 100.00\nPayment date: 2026-12-10"),
        ),
        ("Invoice", format!("{bill}Payment status: due")),
        (
            "Invoice",
            format!("{bill}Payment status: paid\nAmount due: DKK 100"),
        ),
        ("Invoice", format!("{bill}Amount due: $100.00")),
        ("Invoice", format!("{bill}Amount due: DKK 1,000.00")),
        ("Invoice", format!("{bill}Amount due: USD 1e4")),
        ("Invoice", format!("{bill}Amount due: XXX 100.00")),
        (
            "Invoice",
            format!("{bill}Amount due: DKK 100.00\nTotal: DKK 99.00"),
        ),
        (
            "Invoice",
            format!("{bill}Amount due: DKK 100.00\nMinimum due: EUR 50.00"),
        ),
        (
            "Invoice",
            format!("{bill}Amount due: DKK 100.00\nMinimum due: DKK 100.0001"),
        ),
        (
            "Invoice",
            format!("{bill}Amount due: DKK 100.00\nRouting number: fixture"),
        ),
        (
            "Invoice",
            format!("{bill}Amount due: DKK 100.00\nPatient: fixture"),
        ),
        ("Invoice", format!("{bill}Due date: 10/12/2026")),
        ("Invoice", format!("{bill}Due date: 2026-02-29")),
        (
            "Hotel reservation",
            "Hotel: Fixture Hotel\nCheck-in: December 10".into(),
        ),
        (
            "Hotel reservation",
            "Restaurant: Fixture Venue\nStart: 2026-12-10".into(),
        ),
        (
            "Hotel reservation",
            format!("{hotel}\nBooking type: Restaurant"),
        ),
        (
            "Hotel reservation",
            format!("{hotel}\nCheck-out: 2026-12-09"),
        ),
        (
            "Hotel reservation",
            format!("{hotel}\nCheck-out: 2026-12-11T09:00"),
        ),
        (
            "Hotel reservation",
            format!("{hotel}\nBooking PIN: fixture"),
        ),
        (
            "Flight itinerary",
            "Flight number: SK123\nDeparture: 2026-12-10T09:00Z".into(),
        ),
        ("Flight itinerary", format!("{flight}\nTravel type: Train")),
        ("Flight itinerary", format!("{flight}\nTrain number: IC 89")),
        (
            "Flight itinerary",
            format!("{flight}\nArrival: 2026-12-10T08:30+01:00"),
        ),
        (
            "Flight itinerary",
            format!("{flight}\nArrival: 2026-12-10T11:00-00:00"),
        ),
        (
            "Flight itinerary",
            format!("{flight}\nArrival: 2026-12-10T11:00:60Z"),
        ),
        (
            "Flight itinerary",
            format!("{flight}\nArrival: 2026-12-10T11:00"),
        ),
        ("Flight itinerary", format!("{flight}\nFrom: AMS")),
        (
            "Flight itinerary",
            format!("Leg 1:\n{flight}\nLeg 2:\nFrom: AMS"),
        ),
        ("Flight itinerary", format!("Leg 2:\n{flight}")),
        (
            "Flight itinerary",
            format!("Leg 1:\n{flight}\nLeg 2:\n{flight}"),
        ),
        (
            "Flight itinerary",
            format!("Leg 1:\n{flight}\nLeg 3:\n{flight}"),
        ),
    ];
    for (subject, body) in cases {
        assert!(
            facts(subject, &body, vec![], vec![]).is_empty(),
            "{subject}\n{body}"
        );
    }

    let itinerary = (1..=5)
        .map(|i| format!("Leg {i}:\nFrom: A\nTo: B\nDeparture: 2026-12-1{i}T09:00Z"))
        .collect::<Vec<_>>()
        .join("\n");
    let (four_legs, _) = itinerary.split_once("\nLeg 5:").unwrap();
    let valid = serde_json::to_value(facts("Bus itinerary", four_legs, vec![], vec![])).unwrap();
    assert_eq!(valid[0]["legs"].as_array().unwrap().len(), 4);
    assert_eq!(
        valid[0]["evidence"],
        serde_json::json!(["line:4", "line:8", "line:12", "line:16"])
    );
    assert!(facts("Bus itinerary", &itinerary, vec![], vec![]).is_empty());
}

#[test]
fn practical_highlights_use_stated_payment_roles_and_times() {
    let cases = [
        ("Issuer: Fixture\nDue date: 2026-12-10", "due"),
        ("Issuer: Fixture\nAmount paid: 42.00 DKK", "paid"),
        ("Issuer: Fixture\nRefund amount: DKK 42.00", "refunded"),
        (
            "Issuer: Fixture\nAmount due: DKK 42.00\nStatus: Autopay",
            "autopay",
        ),
    ];
    for (body, status) in cases {
        let value = serde_json::to_value(facts("Invoice", body, vec![], vec![])).unwrap();
        assert_eq!(value[0]["status"], status);
    }

    let body = "Travel type: Flight\nFrom: HND\nTo: LAX\nDeparture: 2026-12-10T11:00+09:00\nArrival: 2026-12-10T07:00-08:00";
    let value = serde_json::to_value(facts("Travel itinerary", body, vec![], vec![])).unwrap();
    assert_eq!(value[0]["travelType"], "flight");
    assert_eq!(
        value[0]["legs"][0]["arrival"]["iso"],
        "2026-12-10T07:00-08:00"
    );
}

#[test]
fn tracking_comes_from_one_labeled_value_and_a_recognized_shipment() {
    for (carrier, label, value, expected) in [
        (
            "UPS",
            "Tracking #",
            "1z999aa10123456784",
            "1Z999AA10123456784",
        ),
        ("PostNord", "Pakkenummer", "AA123456785DK", "AA123456785DK"),
        (
            "postnord",
            "Tracking number",
            "001234567890123452",
            "001234567890123452",
        ),
    ] {
        let body = format!(
            "Carrier: {carrier}\r\nShipment status: In transit\r\n{label}: {value}\r\nExpected delivery: 2026-12-10\r\n"
        );
        let result =
            serde_json::to_value(facts("Shipment confirmation", &body, vec![], vec![])).unwrap();
        assert_eq!(
            result,
            serde_json::json!([{
                "kind":"shipment","source":"text","confidence":"supported",
                "carrier":carrier,"status":"In transit","trackingNumber":expected,
                "expectedAt":{"iso":"2026-12-10"},"evidence":["line:1","line:2","line:3","line:4"]
            }])
        );
    }

    let ups = "Carrier: UPS\nShipment status: Shipped";
    let fixtures = [
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: 1Z999AA10123456783"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: AA123456785DK"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nOrder number: 1Z999AA10123456784"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: 1Z999AA10123456784 / 1Z999AA10123456784"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: 1Z999AA10123456784\nParcel number: NOSECOND"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nCarrier: Unknown\nTracking number: 1Z999AA10123456784"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nDelivery status: Cancelled\nTracking number: 1Z999AA10123456784"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\n> Tracking number: 1Z999AA10123456784"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: https://example.invalid/1Z999AA10123456784"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: 1Z999AA10123456784\nPickup-code: fixture"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: 1Z999AA10123456784\nMedical result: fixture"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: 1Z999AA10123456784\nCredit card: fixture"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: 1Z999AA10123456784\nPassword: fixture"),
        ),
        (
            "Shipping confirmation",
            format!("{ups}\nTracking number: 1Z999AA10123456784\nOther reference: 123456"),
        ),
        (
            "Payment receipt",
            format!("{ups}\nTracking number: 1Z999AA10123456784"),
        ),
        (
            "Shipping confirmation",
            format!(
                "{ups}\nTracking number: 1Z999AA10123456784\n{}",
                "x".repeat(TEXT_CHARS)
            ),
        ),
    ];
    for (subject, body) in fixtures {
        assert!(
            facts(subject, &body, vec![], vec![]).is_empty(),
            "{subject}\n{body}"
        );
    }
}
