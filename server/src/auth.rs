use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::error::ApiError;

const B64URL: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Argon2id tuning (spec §"Server behavior summary": m=64MiB, t=3, p=1).
const M_COST_KIB: u32 = 64 * 1024;
const T_COST: u32 = 3;
const P_COST: u32 = 1;

/// CSPRNG fill.
pub fn fill_random(buf: &mut [u8]) {
    rand::rng().fill_bytes(buf);
}

/// sha256 hex of a secret (agent token / web-session verifier).
pub fn sha256_hex(secret: &str) -> String {
    let mut h = Sha256::new();
    h.update(secret.as_bytes());
    hex::encode(h.finalize())
}

fn b64url_of(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| B64URL[(*b as usize) % B64URL.len()] as char)
        .collect()
}

/// Agent token: `phub_` + 48 base64url chars (≥256 bits of entropy).
pub fn generate_agent_token() -> String {
    let mut b = [0u8; 48];
    fill_random(&mut b);
    format!("phub_{}", b64url_of(&b))
}

/// Browser session / CSRF cookie value: 32 random bytes in the b64url alphabet.
pub fn generate_session_token() -> String {
    let mut b = [0u8; 32];
    fill_random(&mut b);
    b64url_of(&b)
}

fn argon2() -> Result<Argon2<'static>, ApiError> {
    let params = argon2::ParamsBuilder::new()
        .m_cost(M_COST_KIB)
        .t_cost(T_COST)
        .p_cost(P_COST)
        .build()
        .map_err(|e| ApiError::other(format!("argon2 params: {e}")))?;
    Ok(Argon2::new(
        argon2::Algorithm::Argon2id,
        argon2::Version::default(),
        params,
    ))
}

/// Argon2id hash with a random salt; returns a PHC string.
pub fn hash_password(pw: &str) -> Result<String, ApiError> {
    let salt = argon2::password_hash::generate_salt();
    argon2()?
        .hash_password_with_salt(pw.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| ApiError::other(format!("password hash failed: {e}")))
}

pub fn verify_password(pw: &str, hash: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(h) => Argon2::default().verify_password(pw.as_bytes(), &h).is_ok(),
        Err(_) => false,
    }
}

pub fn is_admin(role: &str) -> bool {
    role == "admin"
}

/// Constant-time-ish compare for the CSRF double-submit pair.
pub fn csrf_matches(cookie: Option<&str>, header: Option<&str>) -> bool {
    let (Some(c), Some(h)) = (cookie, header) else {
        return false;
    };
    if c.is_empty() || c.len() != h.len() {
        return false;
    }
    c.bytes().zip(h.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// Peer-address fallback for login rate limiting.
pub struct PeerIp(pub String);

impl PeerIp {
    pub fn or_socket(self, addr: std::net::SocketAddr) -> String {
        if self.0 == "unknown" {
            addr.ip().to_string()
        } else {
            self.0
        }
    }
}

/// Client IP used for login rate limiting (forwarded headers only if trusted).
pub fn client_ip(headers: &axum::http::HeaderMap, trust_proxy: bool) -> PeerIp {
    if trust_proxy {
        if let Some(v) = headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(',').next())
        {
            let v = v.trim();
            if !v.is_empty() {
                return PeerIp(v.to_string());
            }
        }
    }
    headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PeerIp)
        .unwrap_or_else(|| PeerIp("unknown".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_token_shape_and_uniqueness() {
        let a = generate_agent_token();
        let b = generate_agent_token();
        assert!(a.starts_with("phub_"));
        assert_eq!(a.len(), 5 + 48);
        assert_ne!(a, b);
        assert!(a[5..].chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    }

    #[test]
    fn session_token_shape() {
        assert_eq!(generate_session_token().len(), 32);
    }

    #[test]
    fn sha256_verifier_is_stable_and_one_way() {
        let t = generate_agent_token();
        let v = sha256_hex(&t);
        assert_eq!(v.len(), 64);
        assert_eq!(v, sha256_hex(&t));
        assert_ne!(v, sha256_hex(&generate_agent_token()));
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn argon2_roundtrip() {
        let h = hash_password("correct horse battery staple").unwrap();
        assert!(h.starts_with("$argon2id$"));
        assert!(h.contains("m=65536,t=3,p=1"), "params: {h}");
        assert!(verify_password("correct horse battery staple", &h));
        assert!(!verify_password("wrong", &h));
        assert!(!verify_password("x", "not-a-hash"));
    }

    #[test]
    fn csrf_double_submit_check() {
        let t = generate_session_token();
        assert!(csrf_matches(Some(&t), Some(&t)));
        assert!(!csrf_matches(Some(&t), Some(&generate_session_token())));
        assert!(!csrf_matches(None, Some(&t)));
        assert!(!csrf_matches(Some(&t), None));
        assert!(!csrf_matches(Some(""), Some("")));
    }

    #[test]
    fn rate_limiter_window() {
        let l = crate::error::RateLimiter::new();
        for _ in 0..10 {
            assert!(l.check("1.2.3.4", 10, std::time::Duration::from_secs(60)).is_ok());
        }
        assert!(l.check("1.2.3.4", 10, std::time::Duration::from_secs(60)).is_err());
        assert!(l.check("5.6.7.8", 10, std::time::Duration::from_secs(60)).is_ok());
    }

    #[test]
    fn ids_have_prefix_and_24_hex() {
        let id = crate::db::new_id("inst_");
        assert!(id.starts_with("inst_"));
        assert_eq!(id.len(), 5 + 24);
        assert!(id[5..].chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(id, crate::db::new_id("inst_"));
    }
}
