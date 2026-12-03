import AppKit

extension SetupApp {
    func configureSwitchBot() {
        guard !busy, let path = state["directory"] as? String else { return }
        let directory = URL(fileURLWithPath: path).appendingPathComponent(".runtime")
        let credentials = SwitchBotCredentials()
        let metadata = credentials.metadata()
        let saved = metadata["count"] == "1"
        let alert = NSAlert()
        alert.messageText = "SwitchBot"
        if saved && !FileManager.default.fileExists(atPath: directory.appendingPathComponent("switchbot-generation").path) {
            alert.informativeText = tr("mac.switchbot_save_interrupted")
        } else {
            alert.informativeText = tr(saved ? "mac.switchbot_replace" : "mac.switchbot_setup")
        }
        let fields = NSStackView()
        fields.orientation = .vertical; fields.alignment = .leading; fields.spacing = 8
        let token = NSSecureTextField(), secret = NSSecureTextField()
        for (field, title) in [(token, "Token"), (secret, "Secret Key")] {
            field.placeholderString = title
            field.setAccessibilityLabel(title)
            fields.addArrangedSubview(field)
            field.widthAnchor.constraint(equalToConstant: 320).isActive = true
        }
        let help = ActionButton(tr("mac.switchbot_find_keys")) { [weak self] in
            self?.open("https://support.switch-bot.com/hc/en-us/articles/12822710195351")
        }
        fields.addArrangedSubview(help)
        fields.setFrameSize(fields.fittingSize)
        alert.accessoryView = fields
        alert.window.initialFirstResponder = token
        alert.addButton(withTitle: tr("mac.save"))
        alert.addButton(withTitle: tr("mac.cancel"))
        if saved || metadata["status"] != "ok" {
            alert.addButton(withTitle: tr("mac.delete"))
            alert.addButton(withTitle: tr("mac.check_access"))
        }
        defer { token.stringValue = ""; secret.stringValue = "" }
        let result: String
        let success: String
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            result = credentials.save(token: token.stringValue, secret: secret.stringValue, in: directory)
            success = "mac.switchbot_saved"
        case .alertThirdButtonReturn:
            let confirm = NSAlert()
            confirm.messageText = tr("mac.switchbot_remove")
            confirm.addButton(withTitle: tr("mac.cancel"))
            confirm.addButton(withTitle: tr("mac.delete"))
            guard confirm.runModal() == .alertSecondButtonReturn else { return }
            result = credentials.delete(in: directory)
            success = "mac.key_deleted"
        case NSApplication.ModalResponse(rawValue: NSApplication.ModalResponse.alertFirstButtonReturn.rawValue + 3):
            result = credentials.authorize(in: directory)
            success = "mac.access_to_the_saved_key_succeeded"
        default: return
        }
        switch result {
        case "ok": switchBotNotice(success)
        case "recovered": switchBotNotice("mac.switchbot_recovered")
        case "interrupted": switchBotNotice("mac.switchbot_save_interrupted")
        default: switchBotNotice("mac.switchbot_key_error")
        }
    }

    func switchBotNotice(_ key: String) {
        let alert = NSAlert()
        alert.messageText = "SwitchBot"
        alert.informativeText = tr(key)
        alert.runModal()
    }
}
