import Foundation
import BackgroundTasks
import UserNotifications
import LicencaKit

/// The real notification and background-task services.
struct LiveHolderSystem: HolderSystem {
    func requestNotificationPermission() async {
        #if DEBUG
        // Scripted simulator runs cannot answer the system prompt.
        if UserDefaults.standard.bool(forKey: "LicencaSkipNotificationPrompt") { return }
        #endif
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        guard settings.authorizationStatus == .notDetermined else { return }
        _ = try? await center.requestAuthorization(options: [.alert, .sound])
    }

    func notifyChange(number: String, verdict: Verdict) async {
        let bundle = Localizer.bundle(for: Localizer.storedCode())
        let content = UNMutableNotificationContent()
        content.title = Localizer.translate("notification.changed.title", bundle: bundle)
        content.body = Localizer.translate("notification.changed.body", [
            "number": number,
            "verdict": Localizer.translate("verdict.\(verdict.rawValue)", bundle: bundle),
        ], bundle: bundle)
        content.sound = .default
        let request = UNNotificationRequest(identifier: "licenca.changed", content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }

    func scheduleRefresh(earliest: Date) {
        let request = BGAppRefreshTaskRequest(identifier: AppConfig.refreshTaskID)
        request.earliestBeginDate = earliest
        // iOS may run it later, or not at all (Low Power Mode, Background App Refresh off, the app
        // force-quit). The check on open is the guarantee.
        try? BGTaskScheduler.shared.submit(request)
    }

    func cancelRefresh() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: AppConfig.refreshTaskID)
    }
}
