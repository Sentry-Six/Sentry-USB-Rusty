//! One place that decides how this Pi's outbound HTTPS is keyed.
//!
//! reqwest is built without a TLS provider of its own, so every client must
//! come from here: the functions below install the provider first. It offers
//! the hybrid post-quantum key exchange X25519MLKEM768 ahead of X25519, and
//! falls back to X25519 with servers that don't support it.

use std::sync::Once;

/// Installs the process-wide rustls provider once. Safe to call repeatedly.
pub fn ensure_provider() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // Err means another provider is already installed; keep that one.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

/// `reqwest::Client::builder()` with the provider in place.
pub fn client_builder() -> reqwest::ClientBuilder {
    ensure_provider();
    reqwest::Client::builder()
}

/// `reqwest::Client::new()` with the provider in place.
pub fn client() -> reqwest::Client {
    ensure_provider();
    reqwest::Client::new()
}

#[cfg(test)]
mod tests {
    use rustls::NamedGroup;

    #[test]
    fn the_post_quantum_group_is_offered_first() {
        let provider = rustls::crypto::aws_lc_rs::default_provider();
        let groups: Vec<NamedGroup> = provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(groups.first(), Some(&NamedGroup::X25519MLKEM768));
        // The fallback for servers without it.
        assert!(groups.contains(&NamedGroup::X25519));
    }

    #[test]
    fn a_client_builds_once_the_provider_is_installed() {
        assert!(super::client_builder().build().is_ok());
        let _ = super::client();
    }
}
