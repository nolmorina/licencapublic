import Foundation
import Observation
import LicencaKit

/// The app's language: the phone's (default), or one chosen in Settings.
enum AppLanguage: String, CaseIterable, Identifiable, Sendable {
    case system, en, sq
    var id: String { rawValue }
}

/// Every visible string comes from here: `t("verdict.valid")`. Keys mirror the website's i18n
/// (`src/i18n/*/common.ts`, `verify.ts`); the strings live in `Localizable.xcstrings` (en, sq).
/// Placeholders are written `{name}` as on the website.
@MainActor
@Observable
final class Localizer {
    nonisolated static let storageKey = "licenca.language"

    var language: AppLanguage {
        didSet {
            defaults.set(language.rawValue, forKey: Self.storageKey)
            resolve()
        }
    }

    /// The language actually shown: "en" or "sq".
    private(set) var code: String = "en"
    private var bundle: Bundle = .main
    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        language = AppLanguage(rawValue: defaults.string(forKey: Self.storageKey) ?? "") ?? .system
        resolve()
    }

    /// The locale for dates and system controls.
    var locale: Locale { Locale(identifier: code == "sq" ? "sq_XK" : "en_GB") }

    func t(_ key: String, _ args: [String: String] = [:]) -> String {
        Self.translate(key, args, bundle: bundle)
    }

    // MARK: - Vocabulary

    func verdict(_ v: Verdict) -> String { t("verdict.\(v.rawValue)") }
    func profession(_ p: Profession) -> String { t("profession.\(p.rawValue)") }
    func specialty(_ s: Specialty) -> String { t("specialty.\(s.rawValue)") }
    func issuer(_ i: IssuerID) -> String { t("issuer.\(i.rawValue)") }
    func event(_ e: LicenceEventType) -> String { t("event.\(e.rawValue)") }
    func eventReason(_ r: LicenceReason) -> String { t("eventReason.\(r.rawValue)") }
    func reason(_ r: VerdictReason) -> String { r == .ok ? "" : t("reason.\(r.rawValue)") }

    /// The verdict's one-sentence detail, with the relevant date filled in.
    func verdictDetail(_ v: Verdict, licence: LicencePayload?) -> String {
        var date = ""
        if let licence {
            date = v == .notYetValid ? day(licence.validFrom) : day(licence.validUntil)
        }
        return t("verdictDetail.\(v.rawValue)", ["date": date])
    }

    /// "Nurse" or "Specialist doctor · Cardiology".
    func professionLine(_ licence: LicencePayload) -> String {
        if let s = licence.specialty { return "\(profession(licence.profession)) · \(specialty(s))" }
        return profession(licence.profession)
    }

    // MARK: - Dates (always Kosovo time, long form)

    /// A "yyyy-mm-dd" day: "24 November 2026" / "24 nëntor 2026".
    func day(_ ymd: String) -> String {
        Self.formatDay(ymd, locale: locale)
    }

    /// An instant in Kosovo time: "24 November 2026 at 10:05".
    func dateTime(_ date: Date) -> String {
        Self.formatDateTime(date, locale: locale)
    }

    /// An ISO instant as stored in an event ("2026-11-25T09:49:01Z"), shown as a day in Kosovo.
    func eventDay(_ iso: String) -> String {
        guard let d = ISO8601DateFormatter().date(from: iso) else { return iso }
        return Self.formatDayOf(d, locale: locale)
    }

    // MARK: - Static helpers (usable off the main actor, e.g. from a background refresh)

    nonisolated static func bundle(for code: String) -> Bundle {
        guard let path = Bundle.main.path(forResource: code, ofType: "lproj"), let b = Bundle(path: path) else { return .main }
        return b
    }

    nonisolated static func systemCode() -> String {
        Bundle.preferredLocalizations(from: ["en", "sq"], forPreferences: Locale.preferredLanguages).first ?? "en"
    }

    nonisolated static func code(for language: AppLanguage) -> String {
        language == .system ? systemCode() : language.rawValue
    }

    /// The language chosen in Settings, read without the main actor.
    nonisolated static func storedCode(defaults: UserDefaults = .standard) -> String {
        code(for: AppLanguage(rawValue: defaults.string(forKey: storageKey) ?? "") ?? .system)
    }

    nonisolated static func translate(_ key: String, _ args: [String: String] = [:], bundle: Bundle) -> String {
        var s = bundle.localizedString(forKey: key, value: nil, table: "Localizable")
        if s == key, bundle != .main {
            s = Bundle.main.localizedString(forKey: key, value: nil, table: "Localizable")
        }
        for (name, value) in args { s = s.replacingOccurrences(of: "{\(name)}", with: value) }
        return s
    }

    nonisolated static func formatDay(_ ymd: String, locale: Locale) -> String {
        let parts = ymd.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return ymd }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = KosovoCalendar.timeZone
        guard let d = cal.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12)) else { return ymd }
        return formatDayOf(d, locale: locale)
    }

    nonisolated static func formatDayOf(_ date: Date, locale: Locale) -> String {
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = KosovoCalendar.timeZone
        f.calendar = Calendar(identifier: .gregorian)
        f.setLocalizedDateFormatFromTemplate("dMMMMy")
        return f.string(from: date)
    }

    nonisolated static func formatDateTime(_ date: Date, locale: Locale) -> String {
        let f = DateFormatter()
        f.locale = locale
        f.timeZone = KosovoCalendar.timeZone
        f.calendar = Calendar(identifier: .gregorian)
        f.setLocalizedDateFormatFromTemplate("dMMMMyHHmm")
        return f.string(from: date)
    }

    private func resolve() {
        code = Self.code(for: language)
        bundle = Self.bundle(for: code)
    }
}
