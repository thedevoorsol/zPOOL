# Security policy

zPOOL holds user funds in program-owned vaults. If you find a vulnerability, please report it privately first.

## How to report

Open a private advisory: https://github.com/thedevoorsol/zPOOL/security/advisories/new

Please include the affected component (program, relayer, SDK, app), a description, and steps or a proof of concept.
Do not test against funds that are not yours.

## Scope

- On-chain program `EfivvEuBcuydSctvLpe3q436nFQnpp3jztQrJJrjUd1y` (`program/`)
- Relayer and indexer (`relayer/`)
- SDK (`sdk/`)
- The web app at https://www.zpool.fun

## What to expect

We aim to acknowledge a report within 72 hours and to keep you informed until it is resolved. Please give us a
reasonable time to fix an issue before disclosing it publicly.

## Status

The circuits, proving key and verifying key are the audited Privacy Cash artifacts, unchanged. The custody changes in
the program (any token, Token-2022, enforced fee recipient) have not been independently audited. The upgrade authority
is a single maintainer wallet.
