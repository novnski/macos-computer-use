# Rust protected-key settlement contract

This supplements [native typing and substitution behavior](native-actions.md) without changing its no-replay and exact-restoration requirements.

- Rust protected physical-key delivery samples the focused value and selection for 750 ms after
  each verified text segment (at most 100 ms between samples) while the guard remains active.
  A changed value is reported as dispatched, non-replayable `substitutions_applied`; an unreadable
  value or changed focus stays unverified. This bounded sample does not predict later app edits.
- Difference offsets and lengths count extended grapheme clusters, as in the retained Swift API;
  AX selection ranges continue to use UTF-16 code units. Each difference segment is limited to
  200 graphemes and 4096 UTF-8 bytes without splitting a grapheme. To bound diagnostic work,
  fields over 100,000 UTF-16 units report `difference.unavailable: difference_too_large` instead.
