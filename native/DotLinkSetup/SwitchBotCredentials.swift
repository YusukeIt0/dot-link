import Foundation
import Security
import ServiceManagement

struct SwitchBotLogin: Codable {
    let token: String
    let secret: String
    let generation: String

    static func validField(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 1024 && value.utf8.allSatisfy { $0 >= 33 && $0 <= 126 }
    }
}

// The pair and its generation form one Keychain item owned by the signed app.
struct SwitchBotCredentials {
    private let storage: STTCredentials
    init(keychain: SecKeychain? = nil) {
        storage = STTCredentials(keychain: keychain, service: "app.tripsurf.dotlink.switchbot", accounts: ["login"])
    }

    func metadata() -> [String: String] { storage.perform("metadata", provider: "login") }
    func read(interactive: Bool = false) -> [String: String] {
        let result = storage.perform("read", interactive: interactive, provider: "login")
        guard result["status"] == "ok" else { return ["status": result["status"] ?? "unavailable"] }
        guard let encoded = result["key"], let data = Data(base64Encoded: encoded),
              let pair = try? JSONDecoder().decode(SwitchBotLogin.self, from: data),
              SwitchBotLogin.validField(pair.token), SwitchBotLogin.validField(pair.secret),
              UUID(uuidString: pair.generation)?.uuidString.lowercased() == pair.generation
        else { return ["status": "invalid"] }
        return ["status": "ok", "token": pair.token, "secret": pair.secret, "generation": pair.generation]
    }

    private func clearGeneration(in directory: URL) throws {
        let path = directory.appendingPathComponent("switchbot-generation").path
        if unlink(path) != 0 && errno != ENOENT { throw POSIXError(.EIO) }
    }

    func matchesGeneration(_ generation: String, in directory: URL) throws -> Bool {
        let fd = open(directory.appendingPathComponent("switchbot-generation").path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else {
            if errno == ENOENT { return false }
            throw POSIXError(.EIO)
        }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { throw POSIXError(.EIO) }
        guard info.st_size == 36 else { return false }
        return try handle.read(upToCount: 37) == Data(generation.utf8)
    }

    func authorize(in directory: URL) -> String {
        let login = read(interactive: true)
        guard let token = login["token"], let secret = login["secret"], let generation = login["generation"]
        else { return login["status"] ?? "unavailable" }
        do {
            if try matchesGeneration(generation, in: directory) { return "ok" }
        } catch { return "unavailable" }
        // An interrupted change may have revoked this generation while the relay was offline.
        // Re-save the pair under a fresh generation so its old sharing grant stays revoked.
        let result = save(token: token, secret: secret, in: directory)
        return result == "ok" ? "recovered" : result
    }

    func save(token: String, secret: String, in directory: URL) -> String {
        guard SwitchBotLogin.validField(token), SwitchBotLogin.validField(secret) else { return "invalid" }
        let pair = SwitchBotLogin(token: token, secret: secret, generation: UUID().uuidString.lowercased())
        guard let encoded = try? JSONEncoder().encode(pair).base64EncodedString(), encoded.utf8.count <= 4096 else { return "invalid" }
        // Absence of the marker revokes old grants before the Keychain is touched.
        do { try clearGeneration(in: directory) } catch { return "unavailable" }
        guard storage.perform("save", key: encoded, interactive: true, provider: "login")["status"] == "ok" else { return "interrupted" }
        do {
            try Data(pair.generation.utf8).write(to: directory.appendingPathComponent("switchbot-generation"), options: .atomic)
            return "ok"
        } catch { return "interrupted" }
    }

    func delete(in directory: URL) -> String {
        do { try clearGeneration(in: directory) } catch { return "unavailable" }
        return storage.perform("delete", interactive: true, provider: "login")["status"] ?? "unavailable"
    }
}

private func calledByInstalledRelay() -> Bool {
    // The signed helper is also an executable. A pipe alone would let an
    // unrelated local process invoke it as a credential reader.
    guard let payload = Bundle.main.resourceURL?.appendingPathComponent("payload"),
          let job = SMJobCopyDictionary(kSMDomainUserLaunchd, "local.even-g2-dot.bridge" as CFString)?.takeRetainedValue() as? [String: Any],
          let pid = job["PID"] as? NSNumber, pid.int32Value == getppid(),
          let arguments = job["ProgramArguments"] as? [String] else { return false }
    let node = payload.appendingPathComponent(".runtime/bin/node")
    var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    guard proc_pidpath(pid.int32Value, &path, UInt32(path.count)) > 0 else { return false }
    let parentExecutable = URL(fileURLWithPath: String(cString: path)).resolvingSymlinksInPath()
    return parentExecutable == node.resolvingSymlinksInPath() &&
        arguments == [node.path, payload.appendingPathComponent("server/main.ts").path]
}

func runSwitchBotCredentialHelper() -> Never {
    // Only the relay's bounded pipe may receive the result, never the terminal
    // or an accidentally redirected diagnostics file.
    var output = stat()
    guard CommandLine.arguments == [CommandLine.arguments[0], "--switchbot-credential", "read"],
          calledByInstalledRelay(), fstat(STDOUT_FILENO, &output) == 0,
          [S_IFIFO, S_IFSOCK].contains(output.st_mode & S_IFMT)
    else { exit(1) }
    let result = SwitchBotCredentials().read()
    guard let data = try? JSONEncoder().encode(result) else { exit(1) }
    FileHandle.standardOutput.write(data)
    exit(0)
}
