import Foundation

/// Mirrors `WidgetSnapshot` in mobile/src/widget/snapshot.ts.
///
/// When you add a field on the TypeScript side, add it here too — the
/// `JSONDecoder` will silently skip unknown keys (no crash), but the
/// new field won't appear in the widget UI until both sides agree on
/// the shape.
struct WidgetSnapshot: Codable {
  let updatedAt: String
  /// Optional: only present once the app has synced insights from the
  /// laptop (schema_version >= 5). Older snapshots decode with nil.
  let safeToSpend: SafeToSpend?
  let netCashMtd: NetCash
  let cashAccounts: [CashAccount]
  let totalCash: Double
  /// Optional: snapshots from older builds don't have these.
  let netWorth: Double?
  let nextBill: NextBill?

  struct NextBill: Codable {
    let name: String
    let dueDate: String            // YYYY-MM-DD
    let amount: Double?
  }

  struct NetCash: Codable {
    let income: Double
    let spending: Double
    let net: Double
    let transactionCount: Int
  }

  struct SafeToSpend: Codable {
    let amount: Double
    let nextPaycheckDate: String   // YYYY-MM-DD
    let daysUntilPaycheck: Int
    let source: String             // recurring_income | month_end_fallback
  }

  struct CashAccount: Codable, Identifiable {
    let id: Int
    let displayName: String
    let institutionName: String?
    let mask: String?
    let balance: Double
  }
}

extension WidgetSnapshot {
  /// Shared App Group identifier. Must match
  /// `mobile/modules/widget-bridge/ios/WidgetBridgeModule.swift`
  /// and `app.json` ios.entitlements.
  static let appGroup = "group.com.tuskledger.mobile"
  static let snapshotKey = "snapshot"

  /// For the widget gallery ONLY. Never show it in a placed widget, where
  /// invented figures would pass for the owner's: see WidgetContent.
  static let placeholder = WidgetSnapshot(
    updatedAt: ISO8601DateFormatter().string(from: Date()),
    safeToSpend: .init(amount: 1240, nextPaycheckDate: "2026-01-15", daysUntilPaycheck: 9, source: "recurring_income"),
    netCashMtd: .init(income: 5200, spending: 3400, net: 1800, transactionCount: 142),
    cashAccounts: [
      .init(id: 1, displayName: "Chase Checking",    institutionName: "Chase",       mask: "1234", balance: 8421.18),
      .init(id: 2, displayName: "Ally Savings",      institutionName: "Ally Bank",   mask: "9876", balance: 4302.07),
      .init(id: 3, displayName: "Cash Reserve",      institutionName: "Wealthfront", mask: "5544", balance: 1011.55),
    ],
    totalCash: 13734.80,
    netWorth: 250000,
    nextBill: .init(name: "Visa", dueDate: "2026-01-12", amount: 320)
  )
}

/// What a widget has to say.
enum WidgetContent {
  case figures(WidgetSnapshot)
  /// "Hide amounts" is on in the app, which then writes no figures at all,
  /// only when it last wrote: see `HiddenWidgetSnapshot` in snapshot.ts.
  case hidden(updatedAt: String?)
  /// Never synced, unpaired, or no access to the App Group.
  case empty

  private struct Flags: Decodable {
    let amountsHidden: Bool?
    let updatedAt: String?
  }

  static func read() -> WidgetContent {
    guard
      let defaults = UserDefaults(suiteName: WidgetSnapshot.appGroup),
      let json = defaults.string(forKey: WidgetSnapshot.snapshotKey),
      let data = json.data(using: .utf8)
    else { return .empty }
    let decoder = JSONDecoder()
    if let flags = try? decoder.decode(Flags.self, from: data), flags.amountsHidden == true {
      return .hidden(updatedAt: flags.updatedAt)
    }
    if let snapshot = try? decoder.decode(WidgetSnapshot.self, from: data) {
      return .figures(snapshot)
    }
    return .empty
  }
}
