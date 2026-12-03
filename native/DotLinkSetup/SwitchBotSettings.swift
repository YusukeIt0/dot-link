import AppKit

final class SwitchBotSettings {
    let directory: URL
    let credentials: SwitchBotCredentials
    let token = NSSecureTextField()
    let secret = NSSecureTextField()
    var feedback: String?

    init(directory: URL, credentials: SwitchBotCredentials = SwitchBotCredentials()) {
        self.directory = directory
        self.credentials = credentials
        for (field, name) in [(token, "Token"), (secret, "Secret Key")] {
            field.setAccessibilityLabel(name)
            field.font = .systemFont(ofSize: 15)
            field.cell?.usesSingleLineMode = true
            field.cell?.isScrollable = true
            field.heightAnchor.constraint(equalToConstant: 28).isActive = true
        }
    }

    func clearFields() {
        for field in [token, secret] {
            field.abortEditing()
            field.stringValue = ""
        }
    }
}

extension SetupApp {
    func configureSwitchBot() {
        guard !busy, let path = state["directory"] as? String else { return }
        switchBotSettings = SwitchBotSettings(directory: URL(fileURLWithPath: path).appendingPathComponent(".runtime"))
        messageRecord = nil
        render()
    }

    func renderSwitchBot(_ settings: SwitchBotSettings) {
        button(tr("mac.back_to_connection")) { [weak self] in
            self?.switchBotSettings = nil
            self?.render()
        }
        let heading = NSStackView(views: [symbol("house", size: 23), label("SwitchBot", size: 23, bold: true)])
        heading.alignment = .centerY
        heading.spacing = 8
        stack.addArrangedSubview(heading)

        let body = NSStackView()
        body.orientation = .vertical
        body.alignment = .leading
        body.spacing = 12
        body.edgeInsets = NSEdgeInsets(top: 18, left: 18, bottom: 18, right: 18)
        let card = NSBox()
        card.boxType = .custom
        card.borderColor = .separatorColor
        card.borderWidth = 0.5
        card.cornerRadius = 12
        card.fillColor = .controlBackgroundColor
        card.contentViewMargins = .zero
        card.contentView = body
        stack.addArrangedSubview(card)
        card.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -64).isActive = true

        func row(_ view: NSView) {
            body.addArrangedSubview(view)
            view.widthAnchor.constraint(equalTo: body.widthAnchor, constant: -36).isActive = true
        }
        let metadata = settings.credentials.metadata()
        let saved = metadata["count"] == "1"
        let statusKey: String
        if metadata["status"] != "ok" {
            statusKey = "mac.saved_key_unavailable"
        } else if saved && !FileManager.default.fileExists(atPath: settings.directory.appendingPathComponent("switchbot-generation").path) {
            statusKey = "mac.switchbot_save_interrupted"
        } else {
            statusKey = saved ? "mac.switchbot_replace" : "mac.switchbot_setup"
        }
        row(label(tr(statusKey), size: 13))
        for (field, title) in [(settings.token, "Token"), (settings.secret, "Secret Key")] {
            body.addArrangedSubview(label(title, size: 14, bold: true))
            field.removeFromSuperview()
            field.isEnabled = !busy
            row(field)
        }
        let save = ActionButton(tr("mac.save")) { [weak self] in
            guard let self, !self.busy else { return }
            let result = settings.credentials.save(token: settings.token.stringValue, secret: settings.secret.stringValue, in: settings.directory)
            if result == "invalid" {
                settings.feedback = "mac.switchbot_invalid_fields"
                self.render()
                return
            }
            self.finishSwitchBot(result, success: "mac.switchbot_saved", settings: settings)
        }
        save.keyEquivalent = "\r"
        let actions = NSStackView(views: [save])
        actions.spacing = 10
        if saved || metadata["status"] != "ok" {
            let check = ActionButton(tr("mac.check_access")) { [weak self] in
                guard let self, !self.busy else { return }
                let result = settings.credentials.authorize(in: settings.directory)
                self.finishSwitchBot(result, success: "mac.access_to_the_saved_key_succeeded", settings: settings)
            }
            let delete = ActionButton(tr("mac.delete")) { [weak self] in
                guard let self, !self.busy else { return }
                let confirm = NSAlert()
                confirm.messageText = self.tr("mac.switchbot_remove")
                confirm.addButton(withTitle: self.tr("mac.cancel"))
                confirm.addButton(withTitle: self.tr("mac.delete"))
                guard confirm.runModal() == .alertSecondButtonReturn else { return }
                let result = settings.credentials.delete(in: settings.directory)
                self.finishSwitchBot(result, success: "mac.key_deleted", settings: settings)
            }
            actions.addArrangedSubview(check)
            actions.addArrangedSubview(delete)
        }
        for case let control as NSButton in actions.arrangedSubviews {
            control.controlSize = .large
            control.isEnabled = !busy
        }
        body.addArrangedSubview(actions)
        if let feedback = settings.feedback, feedback != statusKey {
            row(label(tr(feedback), size: 13))
        }
        let help = ActionButton(tr("mac.switchbot_find_keys")) { [weak self] in
            self?.open("https://support.switch-bot.com/hc/en-us/articles/12822710195351")
        }
        help.isBordered = false
        help.font = .systemFont(ofSize: 12)
        stack.addArrangedSubview(help)
    }

    private func finishSwitchBot(_ result: String, success: String, settings: SwitchBotSettings) {
        settings.clearFields()
        switch result {
        case "ok": settings.feedback = success
        case "recovered": settings.feedback = "mac.switchbot_recovered"
        case "interrupted": settings.feedback = "mac.switchbot_save_interrupted"
        default: settings.feedback = "mac.switchbot_key_error"
        }
        render()
    }

    func switchBotNotice(_ key: String) {
        let alert = NSAlert()
        alert.messageText = "SwitchBot"
        alert.informativeText = tr(key)
        alert.runModal()
    }
}
