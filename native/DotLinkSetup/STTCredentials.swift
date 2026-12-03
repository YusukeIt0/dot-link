import Foundation
import Security

// The app itself owns this item, including when invoked as a bounded helper.
// No trusted-app wildcard or weakened ACL is installed.
final class STTCredentials {
    let keychain: SecKeychain?
    let service: String
    let accounts: [String]
    init(keychain: SecKeychain? = nil, service: String = "app.tripsurf.dotlink.stt", accounts: [String] = ["soniox", "elevenlabs", "microsoft", "openai", "assemblyai"]) {
        self.keychain = keychain; self.service = service; self.accounts = accounts
    }
    func perform(_ operation: String, key: String = "", interactive: Bool = false, provider: String = "soniox") -> [String: String] {
        if operation == "delete-all" {
            for account in accounts {
                let deleted = perform("delete", interactive: interactive, provider: account)
                if deleted["status"] != "ok" { return deleted }
            }
            return ["status": "ok"]
        }
        guard accounts.contains(provider) else { return ["status": "invalid"] }
        guard ["read", "authorize", "save", "delete", "metadata"].contains(operation) else { return ["status": "invalid"] }
        if operation == "save" && (key.isEmpty || key.utf8.count > 4096 || key.unicodeScalars.contains(where: { $0.value < 0x21 || $0.value > 0x7e })) { return ["status": "invalid"] }
        var selected = keychain
        if selected == nil {
            let status = SecKeychainCopyDefault(&selected)
            guard status == errSecSuccess else { return result(status) }
        }
        guard let selected else { return ["status": "unavailable"] }
        var previousInteraction: DarwinBoolean = true
        guard SecKeychainGetUserInteractionAllowed(&previousInteraction) == errSecSuccess,
              SecKeychainSetUserInteractionAllowed(interactive) == errSecSuccess else { return ["status": "unavailable"] }
        defer { SecKeychainSetUserInteractionAllowed(previousInteraction.boolValue) }
        if !interactive {
            var state: SecKeychainStatus = 0
            let status = SecKeychainGetStatus(selected, &state)
            guard status == errSecSuccess else { return result(status) }
            guard state & UInt32(kSecUnlockStateStatus) != 0 else { return ["status": "locked"] }
        }
        if operation == "metadata" {
            // Attributes only: never read the secret or trigger a permission prompt.
            let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service, kSecAttrAccount as String: provider,
                kSecMatchSearchList as String: [selected], kSecMatchLimit as String: kSecMatchLimitOne,
                kSecReturnAttributes as String: true, kSecReturnData as String: false]
            var attributes: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &attributes)
            if status == errSecItemNotFound { return ["status": "ok", "count": "0"] }
            guard status == errSecSuccess, let values = attributes as? [String: Any] else { return result(status) }
            var metadata = ["status": "ok", "count": "1"]
            if let date = values[kSecAttrModificationDate as String] as? Date {
                metadata["savedAt"] = ISO8601DateFormatter().string(from: date)
            }
            return metadata
        }
        let account = provider
        var item: SecKeychainItem?
        var length: UInt32 = 0
        var bytes: UnsafeMutableRawPointer?
        let needsContent = operation == "read" || operation == "authorize"
        let status = service.withCString { svc in account.withCString { acct in
            if needsContent { return SecKeychainFindGenericPassword(selected, UInt32(service.utf8.count), svc, UInt32(account.utf8.count), acct, &length, &bytes, &item) }
            return SecKeychainFindGenericPassword(selected, UInt32(service.utf8.count), svc, UInt32(account.utf8.count), acct, nil, nil, &item)
        }}
        defer { if let bytes { SecKeychainItemFreeContent(nil, bytes) } }
        if operation == "delete" {
            if status == errSecItemNotFound { return ["status": "ok"] }
            guard status == errSecSuccess, let item else { return result(status) }
            return result(SecKeychainItemDelete(item))
        }
        if operation == "save" {
            let data = Data(key.utf8)
            if status == errSecItemNotFound {
                return data.withUnsafeBytes { raw in
                    service.withCString { svc in account.withCString { acct in
                        result(SecKeychainAddGenericPassword(selected, UInt32(service.utf8.count), svc, UInt32(account.utf8.count), acct, UInt32(data.count), raw.baseAddress!, nil))
                    }}
                }
            }
            guard status == errSecSuccess, let item else { return result(status) }
            return data.withUnsafeBytes { result(SecKeychainItemModifyAttributesAndData(item, nil, UInt32(data.count), $0.baseAddress)) }
        }
        guard status == errSecSuccess else { return result(status) }
        guard let bytes, length > 0, length <= 4096, let value = String(data: Data(bytes: bytes, count: Int(length)), encoding: .utf8) else { return ["status": "invalid"] }
        return operation == "read" ? ["status": "ok", "key": value] : ["status": "ok"]
    }
    private func result(_ status: OSStatus) -> [String: String] {
        switch status {
        case errSecSuccess: return ["status": "ok"]
        case errSecItemNotFound: return ["status": "missing"]
        case errSecUserCanceled: return ["status": "cancelled"]
        case errSecAuthFailed, errSecInteractionNotAllowed: return ["status": "permission"]
        default: return ["status": "unavailable"]
        }
    }
}

func runSTTCredentialHelper() -> Never {
    let operation = [3, 4].contains(CommandLine.arguments.count) ? CommandLine.arguments[2] : "invalid"
    let provider = CommandLine.arguments.count == 4 ? CommandLine.arguments[3] : "soniox"
    var key = ""
    if operation == "save" {
        // A fixed bound avoids blocking or allocating unbounded stdin data.
        let data = FileHandle.standardInput.readData(ofLength: 8193)
        if data.count <= 8192, let input = try? JSONSerialization.jsonObject(with: data) as? [String: String] { key = input["key"] ?? "" }
    }
    let result = STTCredentials().perform(operation, key: key, interactive: ["save", "authorize", "delete", "delete-all"].contains(operation), provider: provider)
    key = ""
    if let data = try? JSONSerialization.data(withJSONObject: result) { FileHandle.standardOutput.write(data) }
    exit(0)
}


// Separate Keychain namespace; the random data key never enters argv or logs.
func runHealthCredentialHelper() -> Never {
    let operation = CommandLine.arguments.count == 3 ? CommandLine.arguments[2] : "invalid"
    let vault = STTCredentials(service: "app.tripsurf.dotlink.health", accounts: ["storage"])
    var result: [String: String] = ["status": "invalid"]
    if ["read", "delete", "authorize"].contains(operation) {
        result = vault.perform(operation, interactive: operation != "read", provider: "storage")
    } else if operation == "create" {
        result = vault.perform("read", interactive: true, provider: "storage")
        if result["status"] == "missing" {
            var bytes = [UInt8](repeating: 0, count: 32)
            if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess {
                let key = Data(bytes).base64EncodedString()
                result = vault.perform("save", key: key, interactive: true, provider: "storage")
                if result["status"] == "ok" { result["key"] = key }
            }
        }
    }
    if let data = try? JSONSerialization.data(withJSONObject: result) { FileHandle.standardOutput.write(data) }
    exit(0)
}
