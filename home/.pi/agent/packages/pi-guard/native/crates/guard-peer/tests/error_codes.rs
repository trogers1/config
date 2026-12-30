//! The codes `PeerError` reports are distinct. One table in error.rs
//! generates `code()`, `ALL_CODES` and the code constants, and its match is
//! exhaustive, so only distinctness is left to check here.

use std::collections::BTreeSet;

use guard_peer::ALL_CODES;

#[test]
fn every_code_is_distinct() {
    let distinct: BTreeSet<&str> = ALL_CODES.iter().copied().collect();
    assert_eq!(distinct.len(), ALL_CODES.len());
}
