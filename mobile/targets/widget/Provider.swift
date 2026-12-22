import SwiftUI
import WidgetKit

/// One TimelineProvider for all widget sizes. The RN app calls
/// `WidgetCenter.reloadAllTimelines()` after every successful sync,
/// so we don't need a rich timeline — we surface whatever is
/// currently in the App Group container and let the next reload
/// bring fresh data.
///
/// The 15-minute `.after(...)` policy is a safety net for the case
/// where the user hasn't opened the app in a while and the sync hook
/// never fired. iOS may stretch that interval to save battery, which
/// is fine — the staleness is shown in the widget footer.
struct WidgetEntry: TimelineEntry {
  let date: Date
  let content: WidgetContent
}

struct Provider: TimelineProvider {
  /// Shown for a moment while loading; iOS redacts the text itself.
  func placeholder(in context: Context) -> WidgetEntry {
    WidgetEntry(date: Date(), content: .figures(.placeholder))
  }

  func getSnapshot(in context: Context, completion: @escaping (WidgetEntry) -> Void) {
    // The sample is for the gallery, and only if there is nothing better.
    var content = WidgetContent.read()
    if context.isPreview, case .empty = content { content = .figures(.placeholder) }
    completion(WidgetEntry(date: Date(), content: content))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<WidgetEntry>) -> Void) {
    let entry = WidgetEntry(date: Date(), content: .read())
    let nextReload = Date().addingTimeInterval(15 * 60)
    completion(Timeline(entries: [entry], policy: .after(nextReload)))
  }
}
