import Foundation
import Testing
@testable import LicencaKit

/// The pure functions against fixtures computed by the real TypeScript code.
@Suite("Pure functions match the TypeScript implementation")
struct PureFunctionTests {
    @Test("Keccak-256 official vectors")
    func keccakOfficialVectors() {
        #expect(Hex.encode(Keccak256.hash([UInt8]())) == "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470")
        #expect(Hex.encode(Keccak256.hash(Array("abc".utf8))) == "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45")
    }

    @Test("Keccak-256 matches viem, across the 136-byte block boundary")
    func keccakMatchesViem() throws {
        let cases = try Fixtures.load("keccak").array
        #expect(cases.count >= 10)
        for c in cases {
            let input = Hex.decode(c["hexInput"]!.string!)!
            #expect("0x" + Hex.encode(Keccak256.hash(input)) == c["hash"]!.string!, "\(c["label"]!.string!)")
        }
    }

    @Test("JCS and SHA-256 match canonicalize + @noble/hashes")
    func jcs() throws {
        let cases = try Fixtures.load("jcs").array
        #expect(cases.count >= 20)
        for c in cases {
            let name = c["name"]!.string!
            let value = try JSONParser.parse(c["json"]!.string!)
            if c["error"] != nil {
                #expect(throws: CanonicalizationError.self, "\(name)") { try Canonical.canonicalize(value) }
            } else {
                let d = try Canonical.digest(value)
                #expect(d.canonical == c["canonical"]!.string!, "\(name)")
                #expect(d.checksum == c["checksum"]!.string!, "\(name)")
                #expect(d.bytes == c["bytes"]!.int!, "\(name)")
            }
        }
    }

    @Test("ECMAScript number formatting")
    func numbers() {
        let cases: [(Double, String)] = [
            (0, "0"), (-0.0, "0"), (1, "1"), (-1, "-1"), (100, "100"), (1e21, "1e+21"), (1e20, "100000000000000000000"),
            (1.2345678901234568e20, "123456789012345680000"), (0.1, "0.1"), (1e-7, "1e-7"), (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"), (5e-324, "5e-324"), (1.7976931348623157e308, "1.7976931348623157e+308"),
            (333333333.3333333, "333333333.3333333"), (4.5, "4.5"), (0.002, "0.002"), (1e-27, "1e-27"), (123e-20, "1.23e-18"),
        ]
        for (value, expected) in cases { #expect(ECMAScriptNumber.format(value) == expected, "\(value)") }
    }

    @Test("Contract address derivation matches viem getContractAddress")
    func addresses() throws {
        let f = try Fixtures.load("addresses")
        let derivations = f["derivations"]!.array
        #expect(derivations.count == 40)
        for d in derivations {
            let nonce = UInt64(d["nonce"]!.numberValue!)
            #expect(ContractAddress.derive(deployer: d["from"]!.string!, nonce: nonce) == d["address"]!.string!, "nonce \(nonce)")
        }
    }

    @Test("deploymentNonce matches chain.ts")
    func deploymentNonce() async throws {
        let index = DeploymentIndex()
        for l in try Fixtures.load("addresses")["lookups"]!.array {
            let got = await index.deploymentNonce(deployer: l["deployer"]!.string!, contract: l["contract"]!.string!, transactionCount: l["transactionCount"]!.int!)
            #expect(got == l["nonce"]!.int, "\(l)")
        }
    }

    @Test("TAR id parsing and sameTar match tar-id.ts")
    func tarIDs() throws {
        let f = try Fixtures.load("tar-ids")
        for p in f["parsed"]!.array {
            let id = p["id"]!.string!
            let parsed = TarID(id)
            #expect((parsed != nil) == p["isTarId"]!.bool!, "\(id)")
            guard let parsed, p["isTarId"]!.bool! else { continue }
            #expect(parsed.chainIdValue == p["chainId"]!.numberValue!, "\(id)")
            #expect(parsed.contract == p["contract"]!.string!, "\(id)")
            #expect(TarID.spellings(id) == p["spellings"]!.array.compactMap(\.string), "\(id)")
        }
        for s in f["same"]!.array {
            #expect(TarID.same(s["a"]!.string!, s["b"]!.string!) == s["same"]!.bool!, "\(s)")
        }
    }

    @Test("Checksum comparison ignores letter case")
    func checksumCompare() throws {
        for c in try Fixtures.load("checksum-compare").array {
            #expect(Canonical.sameChecksum(c["a"]?.string, c["b"]?.string) == c["same"]!.bool!, "\(c)")
        }
    }

    @Test("Licence payload validation matches licencePayloadSchema")
    func licenceSchema() throws {
        let cases = try Fixtures.load("schemas")["licence"]!.array
        #expect(cases.count > 40)
        for c in cases {
            #expect((LicencePayload(validating: c["value"]) != nil) == c["valid"]!.bool!, "\(c["name"]!.string!)")
        }
    }

    @Test("A validated licence round-trips to the same JCS")
    func licenceRoundTrip() throws {
        for c in try Fixtures.load("schemas")["licence"]!.array where c["valid"]!.bool! {
            let licence = try #require(LicencePayload(validating: c["value"]))
            #expect(try Canonical.canonicalize(licence.jsonValue) == Canonical.canonicalize(c["value"]!))
        }
    }

    @Test("Withdrawal notice validation matches withdrawalPayloadSchema")
    func withdrawalSchema() throws {
        for c in try Fixtures.load("schemas")["withdrawal"]!.array {
            #expect((WithdrawalPayload(validating: c["value"]) != nil) == c["valid"]!.bool!, "\(c["name"]!.string!)")
        }
    }

    @Test("Profile shape matches profileShapeFor")
    func profileShape() throws {
        for c in try Fixtures.load("schemas")["profiles"]!.array {
            #expect((LicenceProfile(c["value"], issuer: .oik) != nil) == c["oik"]!.bool!, "\(c["name"]!.string!) oik")
            #expect((LicenceProfile(c["value"], issuer: .omk) != nil) == c["omk"]!.bool!, "\(c["name"]!.string!) omk")
        }
    }

    @Test("walletFromDid matches profile.ts")
    func dids() throws {
        for c in try Fixtures.load("schemas")["dids"]!.array {
            #expect(walletFromDID(c["did"]!.string!) == c["wallet"]!.string, "\(c["did"]!.string!)")
        }
    }

    @Test("Credential files parse as parseCredentialFile does")
    func credentialFiles() throws {
        for c in try Fixtures.load("schemas")["credentials"]!.array {
            let text = c["text"]!.string!
            let parsed = CredentialFile(parsing: text)
            let expected = c["parsed"]!
            #expect((parsed != nil) == !expected.isNull, "\(text)")
            if let parsed, !expected.isNull {
                #expect(parsed.id == expected["id"]!.string!)
                #expect(parsed.version == expected["version"]!.int!)
                #expect(parsed.data == expected["data"])
            }
        }
    }

    @Test("Today in Kosovo matches todayDate, across midnight and DST")
    func today() throws {
        for c in try Fixtures.load("today").array {
            #expect(KosovoCalendar.today(parseInstant(c["instant"]!.string!)) == c["today"]!.string!, "\(c["instant"]!.string!)")
        }
    }

    @Test("JSON parser follows JSON.parse")
    func parser() throws {
        #expect(throws: JSONSyntaxError.self) { try JSONParser.parse("{\"a\":01}") }
        #expect(throws: JSONSyntaxError.self) { try JSONParser.parse("[1,]") }
        #expect(throws: JSONSyntaxError.self) { try JSONParser.parse("\"tab\there\"") }
        #expect(throws: JSONSyntaxError.self) { try JSONParser.parse("\u{FEFF}{}") }
        #expect(try JSONParser.parse(responseBody: Data("\u{FEFF}{}".utf8)) == .object(JSONObject()))
        #expect(try JSONParser.parse("1e400") == .number(.infinity))
        #expect(try JSONParser.parse("{\"a\":1,\"a\":2}")["a"] == .number(2))
        // Canonically equivalent but different keys stay apart, as in JavaScript.
        let o = try JSONParser.parse("{\"\u{00EB}\":1,\"e\u{0308}\":2}")
        #expect(o.objectValue?.count == 2)
        #expect(JSONValue.jsToNumber(.string(" 2 ")) == 2)
        #expect(JSONValue.jsToNumber(.null) == 0)
        #expect(JSONValue.jsToNumber(nil).isNaN)
        #expect(JSONValue.jsToNumber(.array([.number(3)])) == 3)
        #expect(JSONValue.jsToNumber(.string("0x10")) == 16)
        #expect(JSONValue.jsToNumber(.string("abc")).isNaN)
    }
}
