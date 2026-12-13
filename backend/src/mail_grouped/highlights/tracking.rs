/// Validate the carrier's tracking format and check digit against the labeled value.
pub(super) fn verified(carrier: &str, value: &str) -> Option<String> {
    if !(13..=18).contains(&value.len()) || !value.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        return None;
    }
    let number = value.to_ascii_uppercase();
    let bytes = number.as_bytes();
    let valid = match carrier.to_ascii_lowercase().as_str() {
        "postnord" => match bytes.len() {
            13 => s10(bytes),
            18 if bytes.iter().all(u8::is_ascii_digit) => modulo_ten(bytes, 3, 1),
            _ => false,
        },
        "ups" if bytes.len() == 18 && bytes.starts_with(b"1Z") => modulo_ten(&bytes[2..], 1, 2),
        _ => false,
    };
    valid.then_some(number)
}

fn s10(bytes: &[u8]) -> bool {
    let digits = &bytes[2..11];
    if !bytes[..2]
        .iter()
        .chain(&bytes[11..])
        .all(u8::is_ascii_uppercase)
        || !digits.iter().all(u8::is_ascii_digit)
        || digits[..8].iter().all(|&digit| digit == b'0')
    {
        return false;
    }
    let sum: u16 = digits[..8]
        .iter()
        .zip([8, 6, 4, 2, 3, 5, 9, 7])
        .map(|(&digit, weight)| u16::from(digit - b'0') * weight)
        .sum();
    let check = match 11 - sum % 11 {
        10 => 0,
        11 => 5,
        value => value,
    };
    u16::from(digits[8] - b'0') == check
}

fn modulo_ten(bytes: &[u8], even_weight: u16, odd_weight: u16) -> bool {
    let (&check, data) = bytes.split_last().expect("nonempty tracking format");
    if !check.is_ascii_digit() || data.iter().all(|&digit| digit == b'0') {
        return false;
    }
    let sum: u16 = data
        .iter()
        .enumerate()
        .map(|(index, &byte)| {
            let value = if byte.is_ascii_digit() {
                byte - b'0'
            } else {
                (byte - b'A' + 2) % 10
            };
            u16::from(value)
                * if index % 2 == 0 {
                    even_weight
                } else {
                    odd_weight
                }
        })
        .sum();
    (sum + u16::from(check - b'0')).is_multiple_of(10)
}
