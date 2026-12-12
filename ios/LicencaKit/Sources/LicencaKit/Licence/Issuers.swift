/// The issuers and their vocabulary. Port of the relevant parts of `src/lib/licence/profile.ts`.

/// A text in both languages of the app.
public struct LocalizedText: Sendable, Hashable, Codable {
    public let sq: String
    public let en: String

    public init(sq: String, en: String) {
        self.sq = sq
        self.en = en
    }
}

/// The two chambers. Their raw values are the ids used by the web app (`oik`, `omk`).
public enum IssuerID: String, Sendable, Hashable, Codable, CaseIterable {
    /// Kosovo Chamber of Nurses, Midwives and Other Health Professionals. Numbers `OIK-000000`.
    case oik
    /// Kosovo Chamber of Doctors. Numbers `OMK-000000`.
    case omk

    public var issuer: Issuer { Issuer.all[self]! }
}

/// `@type` of a licence record.
public enum LicenceType: String, Sendable, Hashable, Codable, CaseIterable {
    case nursingLicence = "NursingLicence"
    case medicalLicence = "MedicalLicence"
}

public enum Profession: String, Sendable, Hashable, Codable, CaseIterable {
    case nurse
    case midwife
    case specialistNurse = "specialist_nurse"
    case doctor
    case specialistDoctor = "specialist_doctor"
}

/// Specialties a specialist doctor's licence may carry.
public enum Specialty: String, Sendable, Hashable, Codable, CaseIterable {
    case internalMedicine = "internal_medicine"
    case generalSurgery = "general_surgery"
    case paediatrics
    case gynaecologyObstetrics = "gynaecology_obstetrics"
    case anaesthesiology
    case cardiology
    case familyMedicine = "family_medicine"
    case radiology
    case psychiatry
    case emergencyMedicine = "emergency_medicine"
    case orthopaedics
    case neurology
}

/// One chamber, as described once in `ISSUERS` of profile.ts.
public struct Issuer: Sendable, Hashable {
    public let id: IssuerID
    /// Identifier of the organisation in its profile (a demonstration URI).
    public let uri: String
    public let name: LocalizedText
    public let shortName: LocalizedText
    /// Licence numbers are `<prefix>-` and six digits.
    public let numberPrefix: String
    public let recordType: LicenceType
    public let professions: [Profession]
    /// The profession whose licence must carry a specialty (and the only one that may), or nil.
    public let specialistProfession: Profession?
    public let specialties: [Specialty]
    /// The profile's `@id`.
    public let profileURI: String

    public static let all: [IssuerID: Issuer] = [
        .oik: Issuer(
            id: .oik,
            uri: "https://licenca.example/issuer/kosovo-chamber-of-nurses",
            name: LocalizedText(
                sq: "Oda e Infermierëve, Mamive dhe Profesionistëve të tjerë Shëndetësorë të Kosovës",
                en: "Kosovo Chamber of Nurses, Midwives and Other Health Professionals"),
            shortName: LocalizedText(sq: "Oda e Infermierëve të Kosovës", en: "Kosovo Chamber of Nurses"),
            numberPrefix: "OIK",
            recordType: .nursingLicence,
            professions: [.nurse, .midwife, .specialistNurse],
            specialistProfession: nil,
            specialties: [],
            profileURI: "https://licenca.example/tar-profile/nursing-licence/v1"),
        .omk: Issuer(
            id: .omk,
            uri: "https://licenca.example/issuer/kosovo-chamber-of-doctors",
            name: LocalizedText(sq: "Oda e Mjekëve të Kosovës", en: "Kosovo Chamber of Doctors"),
            shortName: LocalizedText(sq: "Oda e Mjekëve të Kosovës", en: "Kosovo Chamber of Doctors"),
            numberPrefix: "OMK",
            recordType: .medicalLicence,
            professions: [.doctor, .specialistDoctor],
            specialistProfession: .specialistDoctor,
            specialties: Specialty.allCases,
            profileURI: "https://licenca.example/tar-profile/medical-licence/v1"),
    ]

    /// The issuers in a fixed order (oik, omk).
    public static let list: [Issuer] = IssuerID.allCases.map { all[$0]! }

    /// Which issuer a licence number belongs to (`/^([A-Z]+)-\d{6}$/` and a known prefix).
    public static func issuer(ofNumber number: String) -> IssuerID? {
        let s = Array(number.unicodeScalars)
        guard let dash = s.firstIndex(of: "-"), dash > 0 else { return nil }
        let prefix = s[..<dash]
        let digits = s[(dash + 1)...]
        guard prefix.allSatisfy({ ("A"..."Z").contains($0) }), digits.count == 6, digits.allSatisfy({ ("0"..."9").contains($0) }) else { return nil }
        let p = String(String.UnicodeScalarView(prefix))
        return list.first { $0.numberPrefix == p }?.id
    }

    /// Which issuer issues records of this `@type`.
    public static func issuer(ofType type: LicenceType) -> IssuerID {
        list.first { $0.recordType == type }!.id
    }

    /// True for the profession whose licence must carry a specialty.
    public static func requiresSpecialty(_ profession: Profession) -> Bool {
        list.contains { $0.specialistProfession == profession }
    }

    /// True when `number` is a licence number of any issuer (`/^(?:OIK|OMK)-\d{6}$/`).
    public static func isLicenceNumber(_ number: String) -> Bool {
        issuer(ofNumber: number) != nil
    }
}

/// Exact (scalar-by-scalar) match of a raw value, never canonical equivalence: a Kelvin sign is not
/// a "K" in JavaScript, so it is not one here either.
func exactCase<T: RawRepresentable & CaseIterable>(_ type: T.Type, _ value: JSONValue?) -> T? where T.RawValue == String {
    guard let s = value?.stringValue else { return nil }
    return T.allCases.first { exactlyEqual($0.rawValue, s) }
}

/// `walletFromDid`: the wallet a `did:pkh:eip155:<chain>:<0x address>` names, lower-case.
public func walletFromDID(_ did: String?) -> String? {
    guard let did else { return nil }
    let prefix = "did:pkh:eip155:"
    guard did.unicodeScalars.starts(with: prefix.unicodeScalars) else { return nil }
    let rest = Array(did.unicodeScalars.dropFirst(prefix.unicodeScalars.count))
    var i = 0
    while i < rest.count, ("0"..."9").contains(rest[i]) { i += 1 }
    guard i > 0, i < rest.count, rest[i] == ":" else { return nil }
    let addr = Array(rest[(i + 1)...])
    guard addr.count == 42, addr[0] == "0", addr[1] == "x", addr[2...].allSatisfy({ $0.properties.isASCIIHexDigit }) else { return nil }
    return String(String.UnicodeScalarView(addr)).lowercased()
}

/// The parts of a stored TAR Profile that verification reads (`profileShapeFor` in profile.ts).
public struct LicenceProfile: Sendable, Hashable {
    public let id: String
    public let organizationID: String
    public let organizationName: LocalizedText
    public let publicKey: String
    public let keyIssued: String

    /// Nil unless `value` has the shape of `issuer`'s profile (extra members are allowed).
    public init?(_ value: JSONValue?, issuer: IssuerID) {
        guard case .object(let o)? = value,
              let id = o["@id"]?.stringValue, exactlyEqual(id, issuer.issuer.profileURI),
              case .object(let org)? = o["schema:organization"],
              let orgID = org["@id"]?.stringValue,
              case .object(let name)? = org["schema:name"],
              let sq = name["sq"]?.stringValue, let en = name["en"]?.stringValue,
              case .object(let key)? = org["tar:organization_key"],
              let pub = key["tar:public_key"]?.stringValue,
              let issued = key["tar:issued"]?.stringValue
        else { return nil }
        self.id = id
        organizationID = orgID
        organizationName = LocalizedText(sq: sq, en: en)
        publicKey = pub
        keyIssued = issued
    }
}
