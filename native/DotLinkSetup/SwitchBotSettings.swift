import AppKit

enum SwitchBotConnection {
    case disconnected, checking, connected, unavailable

    var presentation: (key: String, icon: String, color: NSColor) {
        switch self {
        case .connected: return ("mac.connected", "checkmark.circle.fill", .systemGreen)
        case .disconnected: return ("mac.health_not_connected", "exclamationmark.circle", .systemOrange)
        case .checking: return ("mac.health_loading", "arrow.triangle.2.circlepath", .secondaryLabelColor)
        case .unavailable: return ("mac.switchbot_connection_unavailable", "exclamationmark.circle", .systemOrange)
        }
    }
}

final class SwitchBotSettings {
    let directory: URL
    let credentials: SwitchBotCredentials
    let token = NSSecureTextField()
    let secret = NSSecureTextField()
    var feedback: String?
    var connection: SwitchBotConnection = .disconnected { didSet { connectionChanged?() } }
    var verifiedGeneration: String?
    var connectionChanged: (() -> Void)?
    private var probe: Process?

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

    func stopChecking() {
        let previous = probe
        probe = nil
        if let previous, previous.isRunning { previous.terminate() }
        verifiedGeneration = nil
    }

    func verifyConnection(using payload: URL) {
        stopChecking()
        let login = credentials.read()
        guard let generation = login["generation"], let token = login["token"], let secret = login["secret"],
              (try? credentials.matchesGeneration(generation, in: directory)) == true,
              let input = try? JSONEncoder().encode(["token": token, "secret": secret]) else {
            connection = login["status"] == "missing" ? .disconnected : .unavailable
            return
        }
        connection = .checking
        let task = Process(), stdin = Pipe(), stdout = Pipe()
        task.executableURL = payload.appendingPathComponent(".runtime/bin/node")
        task.arguments = [payload.appendingPathComponent("scripts/mac-setup.mjs").path, "switchbot-check"]
        task.currentDirectoryURL = payload
        task.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"]
        task.standardInput = stdin
        task.standardOutput = stdout
        task.standardError = FileHandle.nullDevice
        task.terminationHandler = { [weak self] finished in
            let data = stdout.fileHandleForReading.readDataToEndOfFile()
            let reply = try? JSONDecoder().decode([String: String].self, from: data)
            let success = finished.terminationStatus == 0 && reply?["kind"] == "result" && reply?["switchbotConnection"] == "connected"
            DispatchQueue.main.async {
                guard let self, self.probe === finished else { return }
                self.probe = nil
                if success, (try? self.credentials.matchesGeneration(generation, in: self.directory)) == true {
                    self.verifiedGeneration = generation
                    self.connection = .connected
                } else {
                    self.connection = .unavailable
                }
            }
        }
        // The validated pair fits in a pipe. No credential enters argv or the environment.
        stdin.fileHandleForWriting.write(input)
        stdin.fileHandleForWriting.closeFile()
        probe = task
        do { try task.run() }
        catch { probe = nil; connection = .unavailable }
    }
}

extension SetupApp {
    func configureSwitchBot() {
        guard !busy, let path = state["directory"] as? String else { return }
        let settings = SwitchBotSettings(directory: URL(fileURLWithPath: path).appendingPathComponent(".runtime"))
        switchBotSettings = settings
        settings.verifyConnection(using: payload)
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
        let statusIcon = symbol("exclamationmark.circle", size: 13)
        let statusText = label("", size: 12, bold: true)
        row(connectionStatusRow(icon: statusIcon, text: statusText))
        settings.connectionChanged = { [weak self, weak settings, weak statusIcon, weak statusText] in
            guard let self, let settings else { return }
            var state = settings.connection
            if metadata["status"] != "ok" {
                state = .unavailable
            } else if !saved {
                state = .disconnected
            } else if state == .connected, settings.verifiedGeneration.flatMap({
                try? settings.credentials.matchesGeneration($0, in: settings.directory)
            }) != true {
                state = .unavailable
            }
            let mark = state.presentation
            statusIcon?.image = NSImage(systemSymbolName: mark.icon, accessibilityDescription: nil)?
                .withSymbolConfiguration(.init(pointSize: 13, weight: .regular))
            statusIcon?.contentTintColor = mark.color
            statusText?.stringValue = self.tr(mark.key)
        }
        settings.connectionChanged?()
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
                self.finishSwitchBot(result, success: nil, settings: settings)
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

    private func finishSwitchBot(_ result: String, success: String?, settings: SwitchBotSettings) {
        settings.clearFields()
        switch result {
        case "ok": settings.feedback = success
        case "recovered": settings.feedback = "mac.switchbot_recovered"
        case "interrupted": settings.feedback = "mac.switchbot_save_interrupted"
        default: settings.feedback = "mac.switchbot_key_error"
        }
        settings.verifyConnection(using: payload)
        render()
    }

    func switchBotNotice(_ key: String) {
        let alert = NSAlert()
        alert.messageText = "SwitchBot"
        alert.informativeText = tr(key)
        alert.runModal()
    }
}
