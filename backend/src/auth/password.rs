//! The rule for a new password: at registration, at a change, from a reset link and from the
//! command line. Length counts Unicode code points. An account without a second factor (a passkey
//! or an authenticator) needs a longer password. Passwords on the bundled list of common passwords
//! are refused whatever their length. A password set before this rule keeps signing in.

use std::sync::LazyLock;

use super::*;

/// The shortest password for an account without a passkey or an authenticator.
pub(super) const MIN_ALONE: usize = 15;
/// The shortest password for an account with a passkey or an authenticator.
pub(super) const MIN_WITH_FACTOR: usize = 8;

/// The most common passwords of 8 or more code points, in lower case and sorted by their bytes.
/// Source and license: `common-passwords.LICENSE.txt`.
static COMMON: LazyLock<Vec<&'static str>> =
    LazyLock::new(|| include_str!("common-passwords.txt").lines().collect());

/// The fewest code points a new password needs.
pub(super) fn minimum(second_factor: bool) -> usize {
    if second_factor {
        MIN_WITH_FACTOR
    } else {
        MIN_ALONE
    }
}

/// Whether the password is on the list of common passwords, in any letter case.
pub(super) fn is_common(password: &str) -> bool {
    COMMON
        .binary_search(&password.to_lowercase().as_str())
        .is_ok()
}

/// Why the password cannot be a new password, written for the user, or `None` when it can.
pub(super) fn problem(password: &str, second_factor: bool) -> Option<String> {
    let length = password.chars().count();
    let minimum = minimum(second_factor);
    if length < minimum {
        return Some(format!(
            "Use a password with at least {minimum} characters."
        ));
    }
    if length > PASSWORD_LIMIT {
        return Some(format!(
            "Use a password with at most {PASSWORD_LIMIT} characters."
        ));
    }
    if is_common(password) {
        return Some("This password is on a list of common passwords. Choose another.".into());
    }
    None
}

/// Refuses a new password with a 400 that says why.
pub(super) fn validate(password: &str, second_factor: bool) -> Result<(), ApiError> {
    problem(password, second_factor).map_or(Ok(()), |message| Err(invalid(message)))
}

/// Whether the user has a second factor: a passkey, or an authenticator when `authenticator`
/// counts (a reset link that removes it passes false).
pub(super) async fn second_factor(
    db: &mut SqliteConnection,
    user: i64,
    authenticator: bool,
) -> Result<bool, ApiError> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM passkeys WHERE user_id = users.id)
                OR (? AND totp_enabled_at IS NOT NULL)
         FROM users WHERE id = ?",
    )
    .bind(authenticator)
    .bind(user)
    .fetch_optional(db)
    .await
    .map_err(ApiError::internal)
    .map(|found| found.unwrap_or(false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_list_is_lowercase_sorted_unique_and_long_enough_to_matter() {
        assert!(COMMON.len() > 40_000, "{}", COMMON.len());
        for pair in COMMON.windows(2) {
            assert!(
                pair[0] < pair[1],
                "{:?} is not before {:?}",
                pair[0],
                pair[1]
            );
        }
        for entry in COMMON.iter() {
            assert_eq!(entry.to_lowercase(), *entry);
            assert!(
                (MIN_WITH_FACTOR..=PASSWORD_LIMIT).contains(&entry.chars().count()),
                "{entry:?}"
            );
        }
    }

    #[test]
    fn common_passwords_match_in_any_case() {
        for password in ["password1", "PassWord1", "QWERTYUIOP", "iloveyou2"] {
            assert!(is_common(password), "{password}");
        }
        for password in [
            "synthetic initial passphrase",
            "correct horse battery staple",
            "password1 but longer",
        ] {
            assert!(!is_common(password), "{password}");
        }
    }

    #[test]
    fn length_counts_code_points_and_depends_on_a_second_factor() {
        // 14 code points of several UTF-16 units and UTF-8 bytes each.
        let short = "🦀".repeat(14);
        assert!(problem(&short, false).unwrap().contains("at least 15"));
        assert_eq!(problem(&"🦀".repeat(15), false), None);
        assert_eq!(problem(&short, true), None);
        assert!(
            problem("seven c", true)
                .unwrap()
                .contains("at least 8 characters.")
        );
        assert_eq!(problem("eight ch", true), None);
        assert!(
            problem(&"a".repeat(PASSWORD_LIMIT + 1), true)
                .unwrap()
                .contains("at most 1024")
        );
        assert_eq!(problem(&"ab".repeat(PASSWORD_LIMIT / 2), false), None);
        assert!(
            problem("Password1", true)
                .unwrap()
                .contains("common passwords")
        );
    }
}
