//! The crypto primitives behind ream's `hmacSign`, `hmacVerify`,
//! `randomBytesBase64` and `randomHex`.
//!
//! They lived in warden-engine's `crypto` module until warden dropped it
//! (warden 0.2.9): warden itself never called them, ream does. Their output
//! is unchanged, so a cookie signed before the move still verifies.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

/// HMAC-SHA256 of `data` under `secret`, base64url without padding.
pub fn hmac_sign(data: &str, secret: &[u8]) -> Result<String, String> {
    let mut mac = HmacSha256::new_from_slice(secret).map_err(|e| format!("HMAC key error: {e}"))?;
    mac.update(data.as_bytes());
    Ok(URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes()))
}

/// Whether `signature` (base64url) is the HMAC-SHA256 of `data` under
/// `secret`, compared in constant time.
pub fn hmac_verify(data: &str, signature: &str, secret: &[u8]) -> Result<bool, String> {
    let mut mac = HmacSha256::new_from_slice(secret).map_err(|e| format!("HMAC key error: {e}"))?;
    mac.update(data.as_bytes());
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| "Invalid signature encoding".to_string())?;
    Ok(mac.verify_slice(&sig_bytes).is_ok())
}

fn random(len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; len];
    rand::RngExt::fill(&mut rand::rng(), &mut buf[..]);
    buf
}

/// `len` bytes from the OS-seeded CSPRNG, base64url without padding.
pub fn random_bytes(len: usize) -> String {
    URL_SAFE_NO_PAD.encode(random(len))
}

/// `len` bytes from the OS-seeded CSPRNG, as lowercase hex.
pub fn random_hex(len: usize) -> String {
    random(len).iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    /// RFC 4231 test case 2. These functions sign ream's session cookies: a
    /// signature produced before a dependency bump has to verify after it.
    #[test]
    fn hmac_sha256_matches_the_published_vector() {
        let signature = hmac_sign("what do ya want for nothing?", b"Jefe").expect("signs");
        let bytes = URL_SAFE_NO_PAD.decode(signature).expect("base64url");
        assert_eq!(
            bytes.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn a_signature_round_trips_and_a_wrong_one_does_not() {
        let secret = b"a-secret-of-reasonable-length-32b";
        let sig = hmac_sign("session=abc", secret).expect("signs");
        assert!(hmac_verify("session=abc", &sig, secret).expect("verifies"));
        assert!(!hmac_verify("session=abd", &sig, secret).expect("verifies"));
        assert!(
            !hmac_verify("session=abc", &sig, b"another-secret-entirely-32-bytes")
                .expect("verifies")
        );
        assert!(hmac_verify("session=abc", "not base64url!", secret).is_err());
    }

    /// A generator swapped for one that is not a CSPRNG (zeros, a fixed
    /// seed) would pass every other test; these bytes become session ids and
    /// CSRF tokens.
    #[test]
    fn random_bytes_are_neither_constant_nor_repeated() {
        let seen: HashSet<String> = (0..64).map(|_| random_bytes(32)).collect();
        assert_eq!(seen.len(), 64, "the generator repeated itself");
        assert_eq!(random_bytes(32).len(), 43);

        let hex = random_hex(32);
        assert_eq!(hex.len(), 64);
        assert!(hex
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert!(
            hex.chars().any(|c| c != '0'),
            "the generator produced all zeroes"
        );
    }
}
