# LicencaKit

The verification core of the Licenca iPhone app. It checks a nurse's or doctor's licence **on the
device**, against the chain, with the same verdict and evidence as the website. It is a faithful
Swift port of the TypeScript verifier (`src/lib/registry/*`, `src/lib/licence/verify.ts`,
`withdrawal.ts`, parts of `profile.ts`, `types.ts` and `src/lib/client/api.ts`), and it is tested
against fixtures that the real TypeScript code produced.

Swift 6 language mode, strict concurrency, iOS 18 / macOS 15, `swift-tools-version: 6.0` (no Swift 6.1+
syntax is used; built and tested with Swift 6.4.2, no older toolchain was at hand to try). Foundation and CryptoKit only:
Keccak-256 and the RLP for contract addresses are implemented here (`Crypto/Keccak.swift`,
`Chain/ContractAddress.swift`).

## Using it

```swift
import LicencaKit

let verifier = LicenceVerifier(environment: .local)          // Sendable; keep one

// A verifier scans a QR code or types a number. Always checked live; there is no cache API.
let id = try await verifier.resolve(scannedText)              // throws LicencaError
let result = await verifier.verify(tarId: id)                 // never throws
switch result.verdict {
case .valid: ...                                              // the ONLY verdict shown as valid
case .withdrawn: ...                                          // show nothing about the record
case .unverifiable: ...                                       // never shown as authentic; see result.reason
default: ...
}
```

### Public API

| Type | What it is |
|---|---|
| `LicencaEnvironment` | `name`, `baseURL` (the web app), `rpcURL` (nil = `<baseURL>/api/rpc` relay), `chainId`, `pinnedIssuers: [IssuerID: wallet]`, `isConfigured`, `effectiveRPCURL`, `verificationLink(tarId:)`, `shortLink(licenceNumber:)`, `with(baseURL:)`. `.local` (chain 31337, `http://localhost:3000`, anvil's public accounts `0xf39f…2266` nurses `oik`, `0x7099…79c8` doctors `omk`, as `/api/config` and `registry/docker-compose.yml` name them) and `.production` (Etherlink mainnet 42793, public RPC, **no wallets: `isConfigured == false`**). |
| `LicenceVerifier` | `verify(tarId:)`, `verify(credential:)`, `verify(tarId:presented:)` → `VerificationResult`; `verify(scanned:)` (resolves, then holds the result to a typed number or a link's `?n=`: another number gives `unverifiable` / `number_mismatch` with no licence and no version proofs, as `holdToNumber` on the web); `resolve(_:)` → TAR id; `history(tarId:)` → `[LicenceVerification.TimelineEntry]`; `trustAnchors()`. `init(environment:transport:clock:)`. |
| `LinkParser.classify(_:)` | Pure. → `ScannedInput`: `.tarID(id, link:)`, `.licenceNumber("OIK-100001", link:)`, `.unrecognised`. Accepts `…/v/<id>` (also percent-encoded, with `?proof=1`), `…/certificate/<id>`, `…/n/<number>`, `/?number=`, a bare id with or without `0x` (prefix case-insensitive), a bare number (`oik-100001`, `OIK 100001`, `OIK100001`, en dash). Any host: the check always runs against the pinned environment. `LinkParser.expectedNumber(_:)`: the `n` of a `…/v/<id>?n=<number>` link as the website reads it (trimmed, upper case, at most 32 characters, not checked for form). |
| `VerificationResult` | Mirrors the TS type: `verdict`, `reason`, `tarId`, `chainId`, `contract`, `totalVersions`, `latest`/`presented: VersionProof?` (`computed` vs `onChain` checksum, `registryClaim`, `canonical`, `version`), `presentedSuperseded`, `licence: LicencePayload?`, `withdrawal: WithdrawalEvidence?`, `trust: TrustEvidence` (owner, `deployedAtNonce`, `ownerTrusted`, `issuer`, `profileId`, `profileTrusted`, `profileVerified`, `issuerName`), `rpcURL`, `checkedAt`, and app-only `serverMismatch`. `isValid`. |
| `Verdict`, `VerdictReason` | Raw values are the website's (`not_yet_valid`, `registry_mismatch`, ...), so the web app's translations map 1:1. Three reasons exist only in the app: `config_unreachable`, `server_mismatch`, `not_configured` (all with verdict `unverifiable`). |
| `LicencePayload` | The decoded licence (Codable): `context`, `type`, `licenceNumber`, `holderName`, `profession`, `specialty?`, `status`, `validFrom`, `validUntil` ("yyyy-mm-dd", days in Kosovo), `event` (`type`, `date`, `reason?`), `issuer`. Made from data only by `init?(validating:)`, the port of `licencePayloadSchema`. |
| `Issuer`, `IssuerID`, `Profession`, `Specialty`, `LicenceStatus`, `LicenceEventType`, `LicenceReason`, `WithdrawalCategory` | Vocabulary. `IssuerID.oik.issuer.name.sq` etc. Raw values match the web app's `common` translation keys. |
| `StoredLicence` (Codable) | `tarId`, `version`, `licence`, `lastVerdict`, `lastChecked`, `lastChanged`. `init?(result:)`, `updated(with:) -> (licence, changed)`. Storage is the app's job. |
| `RefreshPolicy` | Holder policy, pure: `backgroundInterval` (24 h), `needsCheckOnOpen(lastChecked:now:)`, `displayState(stored:now:)` / `(stored:lastChecked:now:)` → `.verified(Verdict)`, `.expired`, `.notCheckedRecently`; `didChange(old:new:)`; `isConclusive(_:)`. |
| `HTTPTransport`, `URLSessionTransport`, `HTTPRequest`, `HTTPResponse` | The injectable transport. The default is an ephemeral, cache-less `URLSession`. |
| `CredentialFile` | The downloadable licence file (`licenca.credential/v1`): `init?(parsing:)` (port of `parseCredentialFile`), `jsonText`. |
| `HolderKeyCheck`, `HolderKeyEvidence`, `HolderKeyStage`, `HolderKeyPayload` | The holder key record of a licence (port of `holder-key.ts`): `.notApplicable` (licence not a Chamber's own), `.unavailable`, `.none`, `.cancelled(e)`, `.registered(e)` (`e.publicKey`, `e.stage` `letter`/`phone`, `e.proof`, `e.recordId`). `LicenceVerifier.holderKey(for:)`; lower level `LicenceVerification.checkHolderKey(licenceId:issuer:chain:chainId:nonces:fetch:)` and `verifyHolderKey(_:licenceId:issuer:...)` (same rules as a withdrawal notice: deployed by the Chamber's wallet, `owner()`, latest version, checksum, strict shape). |
| `LicenceVerifier.activate(letter:newKey:beforeSending:)` → `LetterActivation` | Activates a holder letter: verifies licence and key record, checks the letter key is the current `letter` key and not older than 30 days, signs the handover to `newKey`, calls `beforeSending(licenceId, version)` (the app keeps `newKey` as PENDING there; a throw sends nothing), posts it, and confirms on the chain. `.activated(result, evidence)`; `.failed(code)` = nothing was written, the letter still works (`not_sent`, `storage`, `unavailable`, or the app's refusal code); `.unconfirmed(code)` = sent (or maybe sent) but not confirmed: keep `newKey`; `.notALetter`, `.licenceNotVerified`, `.letterNotCurrent`, `.alreadyUsed`, `.expired`. When the chain already names `newKey`, it is `.activated` without sending. |
| `LicenceVerifier.resumeHandover(licenceId:publicKey:sentVersion:)` → `HandoverResumption` | Finishes a handover whose answer was lost, sending nothing: `.adopted(result, evidence)` when the verified record's latest version is `phone` with that key; `.superseded(check)` when a verified version after `sentVersion` names anything else (the handover can then never land: the server only writes it while `sentVersion` is the latest); `.pending` otherwise. |
| `LicencaAPIClient.sendHandover(...)` → `HandoverPost`, `fetchHolderKey(_:)` | `.accepted`, `.refused(code)` (only codes the route answers before writing), `.notSent` (URLSession failures before the request leaves: no host, no connection, TLS), `.unknown(code)` (time-out, lost connection, 5xx, unknown code: may have been written). |
| `LicenceVerifier.presentation(scanned:result:)` → `PresentationCheck`, `Presentations` | The holder's `…/v/<id>?t=&s=` presentation, checked against the verified `phone` key within 90 s; never changes the verdict. `Presentations.parse(link:)`, `verify(licenceId:input:key:now:)`, `message`, `link`, `verifySignature`; `HolderSigningKey.presentationLink(base:licenceId:at:)`. |
| `HolderLetter`, `Base64URL`, `HolderKeyBytes`, `HolderSigningKey`, `SoftwareSigningKey` | `HolderLetter.parse(_:)` / `isLetter` (`<base>/letter/<id>#k=<scalar>`), `expired(_:now:)`, `daysSince`, `handoverMessage`. Strict unpadded base64url. `HolderSigningKey` is any P-256 signer (the app adds a Secure Enclave one); `SoftwareSigningKey` is CryptoKit's, used for the letter key and on devices without a Secure Enclave. |
| Lower level | `LicenceVerification.verify(tarId:deps:presented:)`, `verifyWithdrawalNotice`, `history`, `recheck`; `LicencaAPIClient` (`config()`, `lookupLicenceNumber`, `PayloadSource` reads); `RPCChainReader` (`ChainReading`); `Canonical` (JCS, SHA-256); `TarID`; `ContractAddress`, `DeploymentIndex`; `JSONValue`, `JSONParser`. |

### Trust: what the app takes from the server

- The **chamber wallets are pinned in `LicencaEnvironment`**, never taken from a server (the
  website's browser code takes them from `/api/config`; the app must not).
- `/api/config` is read on every check, only for each chamber's `profileId` and `rootId`. If the
  server names another chain id, another wallet, or lacks a pinned chamber, the check stops before
  any chain read: `unverifiable / server_mismatch`, details in `result.serverMismatch`. Wallet letter
  case does not matter.
- The profile itself is verified on-chain as `verify.ts` does (deployed by the pinned wallet,
  `owner()`, latest version, checksum, shape, `tar:public_key` names the wallet).
- The RPC URL is pinned too (`rpcURL`, or the relay of `baseURL`); `/api/config`'s `rpcUrl` is ignored.
- `/api/config` unreachable → `unverifiable / config_unreachable`. `.production` → `not_configured`.

### Holder policy (`RefreshPolicy`)

- A verifier's scan is always checked live; nothing caches it.
- Stored licence: check on open when never checked or the last successful check is ≥ 24 h old (or
  lies more than 5 minutes in the future: the clock moved). Schedule `BGAppRefreshTask` with
  `earliestBeginDate = now + RefreshPolicy.backgroundInterval`.
- Only a **conclusive** result counts as a successful check: `valid`, `not_yet_valid`, `expired`,
  `suspended`, `revoked`, `withdrawn`. `tampered`, `untrusted`, `not_found`, `unverifiable` leave the
  stored copy and `lastChecked` unchanged (show a warning, but keep the last verified copy; the
  7-day rule makes sure it is never shown as valid for long).
- `displayState`: `revoked`/`withdrawn` stay (final). A date-based verdict past `validUntil` in
  Kosovo is `.expired`, even offline and even when stale; the date is judged at the later of `now`
  and `lastChecked`, so setting the clock back does not undo an expiry. Otherwise, more than 7 days
  since the last successful check (or a last check in the future) is `.notCheckedRecently`, never
  valid. Otherwise the last verdict, with `not_yet_valid` turning `valid` on its first day.
  Only `DisplayState.isValid` may present the licence as valid.
- `didChange(old:new:)`: a conclusive result with a different on-chain version or verdict
  (renewal, correction, suspension, reinstatement, revocation, withdrawal, expiry). Then replace the
  stored copy (`updated(with:)` does it) and tell the holder. On `withdrawn` the holder keeps their
  last verified copy, but the app must not show it as a valid licence.
- The holder's QR code: `environment.verificationLink(tarId:)` (what the website's certificate
  prints), or `shortLink(licenceNumber:)`.

## iOS integration notes (for the app target)

- **ATS**: plain `http://localhost:3000` needs `NSAppTransportSecurity` → `NSAllowsLocalNetworking = YES`
  (no arbitrary-loads exception). It and `NSLocalNetworkUsageDescription` are in the Debug build's
  `Config/Info-Debug.plist` only; Release uses `Config/Info.plist` without them (keep the other keys
  of the two files the same). Signing: the app target's base configuration is
  `Config/Signing.xcconfig`, which includes the git-ignored `Signing.local.xcconfig` (copy
  `Signing.local.xcconfig.example`) holding your `DEVELOPMENT_TEAM`. Not yet tried on a device: check that a LAN IP address loads
  too; if not, add that host under `NSExceptionDomains` for the demo build only.
- **Simulator** reaches the Mac's stack at `localhost`. **A physical iPhone** needs the Mac's LAN
  address. In a Debug build, set it in the app: Settings → "Developer (Debug builds only)" → e.g.
  `http://192.168.x.y:3000` → Save, then quit and reopen the app (or launch with
  `-LicencaLocalBaseURL http://192.168.x.y:3000`). It must be http(s) with a host and no path; the
  app applies it with `LicencaEnvironment.local.with(baseURL:)`, so the RPC relay and the QR links
  follow while the pinned chain id and Chamber wallets do not change. The setting does not exist in
  Release builds. `NSLocalNetworkUsageDescription` covers the local-network prompt. The web app must
  listen on the LAN (`npm run start:lan` with `PUBLIC_BASE_URL` set to the same address); the
  Registries and the chain stay on 127.0.0.1.
- **Holder letter**: the app never activates a letter without the holder confirming it on the
  phone (the dialog names the licence and says the letter is used up). The new key is kept in the
  Keychain as pending before the request is sent; after a lost answer the app finishes on the next
  check (`resumeHandover`) or when the same letter is scanned again (same key), and drops the
  pending key only on `.superseded` or when the holder cancels.
- **Camera** for QR scanning: `NSCameraUsageDescription`.
- **Background refresh**: `UIBackgroundModes` = `fetch`, `BGTaskSchedulerPermittedIdentifiers`.
- `LicenceVerifier` is `Sendable` and safe to share; calls run off the main actor. Results are value
  types; hop to the main actor to publish them.
- Every check reads the chain several times (≈ 10 to 15 small requests); allow a second or two on a
  phone. Each request has a 15 s timeout and one retry, like the website's viem client (a cancelled
  request is not retried).

## Tests

```bash
cd ios/LicencaKit
swift build
swift test                                      # 65 tests in 8 suites (run on 2026-11-25)
LICENCA_LIVE=1 swift test --filter LiveTests    # opt-in, READ ONLY, needs the web app on :3000
```

Fixtures (`Tests/LicencaKitTests/Fixtures/`) come from `scripts/ios-fixtures.ts`, run from the
repository root with `npx tsx --env-file-if-exists=.env scripts/ios-fixtures.ts` (the office list needs
`SERVICE_TOKEN` and an app on a loopback or empty `PUBLIC_BASE_URL`). It imports the REAL TypeScript functions,
records the running stack read-only (public reads, the RPC relay, the office's licence list), derives
the synthetic cases (tampered, wrong chamber, owner not the chamber, profile tampered or unreadable,
chain or Registry down, withdrawn with a verified notice, forged notice, presented files, Kosovo
midnight), and takes every expected result from the TypeScript verifier run on the same recording.
The Swift tests replay each recording through `RecordedTransport` and compare every field of the
result, and fail on any request the TypeScript verifier never made. Re-run the script whenever the
seeded data changes (ids differ on every fresh chain); `live-expected.json` holds the TS verdicts the
live test compares against.

## Where the port differs, and why it does not matter

- `totalVersions` beyond `Int.max` is clamped; versions beyond `Int.max / 2` are asked as
  `Int.max / 2`. The contract reverts either way; the verdict is the same.
- viem's error texts are reproduced from the node's message plus the decoded revert reason, then
  classified with chain.ts's regular expressions. A `Panic(uint256)` revert is `no_such_version`.
  Any HTTP error status from the RPC endpoint is `rpc_unreachable`, as viem's `HttpRequestError` is.
- Retries: one retry after 150 ms on a network failure or a 408/413/429/5xx status (viem's
  `retryCount: 1`).
- Strings: JSON is parsed as UTF-16 like `JSON.parse`; numbers are `Double` like JavaScript;
  object keys are compared by Unicode scalars, never by Swift's canonical equivalence; an unpaired
  surrogate is kept as `JSONValue.invalidString` and refused by JCS, like `canonicalize`.
- `\p{L}` and `\p{M}` in the holder-name rule use Swift's Unicode tables, which may be a Unicode
  version apart from V8's; no real name is affected.
