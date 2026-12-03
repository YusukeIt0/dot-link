import Foundation
import Security

@main struct KeychainTest {
    static func main() throws {
        if CommandLine.arguments[1] == "--probe" {
            SecKeychainSetUserInteractionAllowed(false)
            var item: SecKeychain?
            guard SecKeychainOpen(CommandLine.arguments[2], &item) == errSecSuccess, let item else { fatalError("isolated keychain open failed") }
            let store = STTCredentials(keychain: item, service: "dot-link-isolated-stt-test")
            let metadata = store.perform("metadata")
            assert(metadata["count"] == "1" && metadata["savedAt"] != nil && metadata["key"] == nil)
            let result = store.perform("read")
            #if STT_UPDATED
            print("updated:" + (result["status"] ?? "unknown"))
            #else
            print("original:" + (result["status"] ?? "unknown"))
            #endif
            return
        }
        let directory = CommandLine.arguments[1]
        let path = directory + "/isolated.keychain-db"
        let password = "isolated-test-only"
        var keychain: SecKeychain?
        SecKeychainSetUserInteractionAllowed(false)
        let created = password.withCString { SecKeychainCreate(path, UInt32(password.utf8.count), $0, false, nil, &keychain) }
        guard created == errSecSuccess, let keychain else { fatalError("isolated keychain create failed: \(created)") }
        defer { SecKeychainDelete(keychain) }
        let login = SwitchBotCredentials(keychain: keychain)
        let runtime = URL(fileURLWithPath: directory).appendingPathComponent("switchbot-runtime")
        try FileManager.default.createDirectory(at: runtime, withIntermediateDirectories: false)
        let marker = runtime.appendingPathComponent("switchbot-generation")
        assert(login.read()["status"] == "missing")
        assert(login.save(token: "token-fixture", secret: "secret-fixture", in: runtime) == "ok")
        let first = login.read()
        let firstGeneration = try String(contentsOf: marker, encoding: .utf8)
        assert(first["token"] == "token-fixture" && first["secret"] == "secret-fixture")
        assert(first["generation"] == firstGeneration)
        assert(login.metadata()["token"] == nil && login.metadata()["secret"] == nil)
        assert(login.save(token: "invalid token", secret: "unused", in: runtime) == "invalid")
        assert(login.read() == first)
        assert(login.save(token: "token-fixture", secret: "secret-fixture", in: runtime) == "ok")
        let nextGeneration = try String(contentsOf: marker, encoding: .utf8)
        assert(firstGeneration != nextGeneration && login.read()["generation"] == nextGeneration)
        assert(login.authorize(in: runtime) == "ok")
        assert(login.read()["generation"] == nextGeneration)
        // Interrupted after revocation but before replacing the saved pair.
        try FileManager.default.removeItem(at: marker)
        assert(login.authorize(in: runtime) == "recovered")
        let recovered = login.read()
        let recoveredGeneration = try String(contentsOf: marker, encoding: .utf8)
        assert(recovered["generation"] == recoveredGeneration && recoveredGeneration != nextGeneration)
        assert(recovered["token"] == first["token"] && recovered["secret"] == first["secret"])
        // Also recover when the Keychain update succeeded but publishing its marker failed.
        try FileManager.default.removeItem(at: runtime)
        assert(login.save(token: "new-token-fixture", secret: "new-secret-fixture", in: runtime) == "interrupted")
        let unpublished = login.read()
        assert(!FileManager.default.fileExists(atPath: marker.path))
        try FileManager.default.createDirectory(at: runtime, withIntermediateDirectories: false)
        assert(login.authorize(in: runtime) == "recovered")
        let finalGeneration = try String(contentsOf: marker, encoding: .utf8)
        let final = login.read()
        assert(final["generation"] == finalGeneration && finalGeneration != unpublished["generation"])
        assert(final["token"] == "new-token-fixture" && final["secret"] == "new-secret-fixture")
        assert(login.authorize(in: runtime) == "ok" && login.read() == final)
        // If revoking sharing fails, deletion must stop. Retry with the marker
        // already absent, as after an interrupted credential cleanup.
        try FileManager.default.removeItem(at: marker)
        try FileManager.default.createDirectory(at: marker, withIntermediateDirectories: false)
        assert(login.delete(in: runtime) == "unavailable")
        assert(login.read()["generation"] == finalGeneration)
        try FileManager.default.removeItem(at: marker)
        assert(login.delete(in: runtime) == "ok")
        assert(!FileManager.default.fileExists(atPath: marker.path))
        assert(login.read()["status"] == "missing")
        assert(login.authorize(in: runtime) == "missing")
        assert(!FileManager.default.fileExists(atPath: marker.path))
        assert(login.delete(in: runtime) == "ok")
        let store = STTCredentials(keychain: keychain, service: "dot-link-isolated-stt-test")
        assert(store.perform("read")["status"] == "missing")
        assert(store.perform("metadata") == ["status": "ok", "count": "0"])
        assert(store.perform("save", key: "dummy-stt-test-key")["status"] == "ok")
        assert(store.perform("read")["key"] == "dummy-stt-test-key")
        let metadata = store.perform("metadata")
        assert(metadata["status"] == "ok" && metadata["count"] == "1" && metadata["key"] == nil)
        assert(ISO8601DateFormatter().date(from: metadata["savedAt"] ?? "") != nil)
        Thread.sleep(forTimeInterval: 1.1)
        assert(store.perform("save", key: "dummy-stt-replaced-key")["status"] == "ok")
        assert(store.perform("read")["key"] == "dummy-stt-replaced-key")
        for provider in ["elevenlabs", "microsoft", "openai", "assemblyai"] {
            assert(store.perform("metadata", provider: provider)["count"] == "0")
            assert(store.perform("save", key: "dummy-" + provider, provider: provider)["status"] == "ok")
            assert(store.perform("read", provider: provider)["key"] == "dummy-" + provider)
            assert(store.perform("metadata", provider: provider)["key"] == nil)
            assert(store.perform("read")["key"] == "dummy-stt-replaced-key")
            assert(store.perform("delete", provider: provider)["status"] == "ok")
            assert(store.perform("metadata", provider: provider)["count"] == "0")
        }
        assert(store.perform("read", provider: "unknown")["status"] == "invalid")
        assert(store.perform("read")["key"] == "dummy-stt-replaced-key")
        let replaced = store.perform("metadata")
        assert(replaced["count"] == "1" && replaced["savedAt"] != metadata["savedAt"])
        func probe(_ executable: String) throws -> String {
            let child = Process(); child.executableURL = URL(fileURLWithPath: executable); child.arguments = ["--probe", path]
            let output = Pipe(); child.standardOutput = output; child.standardError = FileHandle.nullDevice
            try child.run(); let data = output.fileHandleForReading.readDataToEndOfFile(); child.waitUntilExit()
            assert(child.terminationStatus == 0)
            return String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let restarted = try probe(CommandLine.arguments[0]); assert(restarted == "original:ok")
        let updated = try probe(CommandLine.arguments[2]); assert(updated == "updated:permission")
        assert(store.perform("authorize") == ["status": "ok"])
        assert(store.perform("metadata") == replaced)
        assert(store.perform("save", key: "invalid key")["status"] == "invalid")
        assert(store.perform("read")["key"] == "dummy-stt-replaced-key")
        assert(SecKeychainLock(keychain) == errSecSuccess)
        assert(store.perform("read")["status"] == "locked")
        assert(store.perform("metadata")["status"] == "locked")
        assert(store.perform("delete")["status"] == "locked")
        assert(password.withCString { SecKeychainUnlock(keychain, UInt32(password.utf8.count), $0, true) } == errSecSuccess)
        assert(store.perform("read")["key"] == "dummy-stt-replaced-key")
        assert(store.perform("delete")["status"] == "ok")
        assert(store.perform("read")["status"] == "missing")
        assert(store.perform("metadata") == ["status": "ok", "count": "0"])
        assert(store.perform("delete")["status"] == "ok")
        for provider in ["soniox", "elevenlabs", "microsoft", "openai", "assemblyai"] {
            assert(store.perform("save", key: "dummy/base64+value=", provider: provider)["status"] == "ok")
            assert(store.perform("save", key: "invalid\nheader", provider: provider)["status"] == "invalid")
        }
        assert(store.perform("delete-all")["status"] == "ok")
        for provider in ["soniox", "elevenlabs", "microsoft", "openai", "assemblyai"] {
            assert(store.perform("metadata", provider: provider)["count"] == "0")
        }
        print("PASS isolated STT Keychain: save, replace, invalid, read, authorize, restart, changed signature denied, metadata without secret access, timestamps, lock, unlock, delete")
    }
}
