import AppKit
import Foundation
import Security
import LocalAuthentication
import CryptoKit
import Darwin

// Candidate owner-operated app. No MCP entry point, remote transport, or
// command-line signing. Requires an independently installed, properly signed
// application with a dedicated Keychain access group. Never fall back to PEM.
private enum OwnerError: Error { case invalid, denied, unavailable, expired }
private let operation = "shared-memory.initialize.v1"
private let groupSuffix = ".codepilot.remote-owner"
private let keyTag = Data("codepilot.remote-owner.p256.v1".utf8)
private let maxSafe: Int64 = 9_007_199_254_740_991

private func matches(_ s: String, _ expression: String) -> Bool {
    guard let range = s.range(of: expression, options: .regularExpression) else { return false }
    return range == s.startIndex..<s.endIndex
}
private func id(_ s: String) -> Bool { matches(s, "[A-Za-z0-9_-]{1,100}") }
private func numberID(_ s: String) -> Bool { matches(s, "[1-9][0-9]{0,19}") }
private func hash(_ s: String) -> Bool { matches(s, "[a-f0-9]{64}") }
private func repository(_ s: String) -> Bool {
    matches(s, "[a-z0-9][a-z0-9_.-]{0,99}/[a-z0-9][a-z0-9_.-]{0,99}")
}
private func nowMS() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
private func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

private struct Grant: Codable {
    let repository: String
    let repository_id: String
    let device_id: String
    let access: String
    let reviewer: Bool
    let enrollment_id: String
    let generation: Int64
    let expires_at: Int64
    let certificate_sha256: String
    var canonical: [Any] { [repository, repository_id, device_id, access, reviewer, enrollment_id, generation, expires_at, certificate_sha256] }
}
private struct Challenge: Codable {
    let schema: Int64
    let operation: String
    let audience: String
    let image_digest: String
    let account_id: String
    let tenant_id: String
    let nonce: String
    let issued_at: Int64
    let expires_at: Int64
    let plan_sha256: String
    let port: Int64
    let grants: [Grant]
    func checkTime(_ now: Int64 = nowMS()) throws {
        guard now >= issued_at, now < expires_at, grants.allSatisfy({ $0.expires_at > now }) else { throw OwnerError.expired }
    }
    func bytes() throws -> Data {
        try JSONSerialization.data(withJSONObject: [operation, schema, audience, image_digest, account_id, tenant_id, nonce,
            issued_at, expires_at, plan_sha256, port, grants.map(\.canonical)] as [Any], options: [.withoutEscapingSlashes])
    }
    static func parse(_ data: Data) throws -> Challenge {
        guard data.count <= 65536,
              let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(object.keys) == Set(["schema","operation","audience","image_digest","account_id","tenant_id","nonce","issued_at","expires_at","plan_sha256","port","grants"]),
              let rows = object["grants"] as? [[String: Any]], (1...32).contains(rows.count),
              rows.allSatisfy({ Set($0.keys) == Set(["repository","repository_id","device_id","access","reviewer","enrollment_id","generation","expires_at","certificate_sha256"]) })
        else { throw OwnerError.invalid }
        let c = try JSONDecoder().decode(Challenge.self, from: data)
        guard c.schema == 1, c.operation == "shared-memory.initialize.v1", id(c.audience),
              matches(c.image_digest, "sha256:[a-f0-9]{64}"), numberID(c.account_id), id(c.tenant_id),
              hash(c.nonce), hash(c.plan_sha256), (1024...65535).contains(c.port),
              c.issued_at >= 0, c.expires_at <= maxSafe, c.expires_at > c.issued_at,
              c.expires_at-c.issued_at == 300_000 else { throw OwnerError.invalid }
        var slots = Set<String>(), enrollments = Set<String>(), repos = [String: String]()
        for g in c.grants {
            guard repository(g.repository), numberID(g.repository_id), id(g.device_id), id(g.enrollment_id),
                  ["read","write"].contains(g.access), !g.reviewer || g.access == "write", g.generation == 1,
                  g.expires_at > c.issued_at, g.expires_at <= maxSafe, hash(g.certificate_sha256),
                  slots.insert(g.repository_id+":"+g.device_id).inserted, enrollments.insert(g.enrollment_id).inserted,
                  repos[g.repository] == nil || repos[g.repository] == g.repository_id else { throw OwnerError.invalid }
            repos[g.repository] = g.repository_id
        }
        return c
    }
}

private func group() throws -> String {
    // Require a dedicated provisioned access group; ad-hoc builds and unsigned
    // binaries cannot use a production signing identity. No caller override.
    guard let task = SecTaskCreateFromSelf(nil),
          let groups = SecTaskCopyValueForEntitlement(task, "keychain-access-groups" as CFString, nil) as? [String],
          let appID = SecTaskCopyValueForEntitlement(task, "com.apple.application-identifier" as CFString, nil) as? String,
          let team = appID.split(separator: ".").first, !team.isEmpty
    else { throw OwnerError.unavailable }
    let wanted = String(team)+groupSuffix
    guard appID == wanted, groups == [wanted],
          SecTaskCopyValueForEntitlement(task, "com.apple.security.get-task-allow" as CFString, nil) as? Bool != true,
          SecTaskCopyValueForEntitlement(task, "get-task-allow" as CFString, nil) as? Bool != true
    else { throw OwnerError.unavailable }
    return wanted
}

private func keyQuery(_ accessGroup: String, context: LAContext) -> [String: Any] {
    [kSecClass as String:kSecClassKey, kSecAttrKeyType as String:kSecAttrKeyTypeECSECPrimeRandom,
     kSecAttrKeyClass as String:kSecAttrKeyClassPrivate, kSecAttrApplicationTag as String:keyTag,
     kSecAttrAccessGroup as String:accessGroup, kSecUseDataProtectionKeychain as String:true,
     kSecUseAuthenticationContext as String:context, kSecReturnRef as String:true, kSecMatchLimit as String:kSecMatchLimitOne]
}
private func existingKey(_ accessGroup: String, context: LAContext) throws -> SecKey? {
    var result: CFTypeRef?
    let status = SecItemCopyMatching(keyQuery(accessGroup, context: context) as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let result, CFGetTypeID(result) == SecKeyGetTypeID() else { throw OwnerError.denied }
    let key = result as! SecKey
    guard let attrs = SecKeyCopyAttributes(key) as? [String: Any],
          attrs[kSecAttrTokenID as String] as? String == kSecAttrTokenIDSecureEnclave as String
    else { throw OwnerError.unavailable }
    return key
}
private func createKey(_ accessGroup: String, context: LAContext) throws -> SecKey {
    // Enrollment is explicitly owner initiated. Do not overwrite an identity.
    guard try existingKey(accessGroup, context: context) == nil else { throw OwnerError.denied }
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                       [.privateKeyUsage, .userPresence], &error)
    else { throw OwnerError.unavailable }
    let attributes: [String: Any] = [
        kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
        kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrKeySizeInBits as String: 256,
        kSecUseDataProtectionKeychain as String: true,
        kSecUseAuthenticationContext as String: context,
        kSecPrivateKeyAttrs as String: [
            kSecAttrIsPermanent as String: true, kSecAttrApplicationTag as String:keyTag,
            kSecAttrAccessGroup as String:accessGroup, kSecAttrAccessControl as String:access
        ]
    ]
    guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else { throw OwnerError.unavailable }
    return key
}
private func publicSPKI(_ key: SecKey) throws -> Data {
    var error: Unmanaged<CFError>?
    guard let pub = SecKeyCopyPublicKey(key),
          let raw = SecKeyCopyExternalRepresentation(pub, &error) as Data?,
          raw.count == 65, raw.first == 4 else { throw OwnerError.unavailable }
    // DER SubjectPublicKeyInfo header for id-ecPublicKey / prime256v1.
    return Data([0x30,0x59,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,0x02,0x01,0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x03,0x42,0x00])+raw
}

private func provider(_ path: String, jq: String) throws -> [String: Any] {
    // Fixed native provider, no shell, no credential extraction or export.
    // The owner-installed executable and app identity are production trust gates.
    let p = Process(), out = Pipe()
    p.executableURL = URL(fileURLWithPath: "/opt/homebrew/bin/gh")
    p.arguments = ["api","--hostname","github.com",path,"--jq",jq]
    p.environment = ["HOME":FileManager.default.homeDirectoryForCurrentUser.path,
                     "PATH":"/opt/homebrew/bin:/usr/bin:/bin","GH_PROMPT_DISABLED":"1"]
    p.standardOutput = out; p.standardError = FileHandle.nullDevice
    p.standardInput = FileHandle.nullDevice
    try p.run()
    let timeout = DispatchWorkItem { if p.isRunning { p.terminate() } }
    DispatchQueue.global().asyncAfter(deadline: .now()+15, execute:timeout)
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit(); timeout.cancel()
    guard p.terminationStatus == 0, data.count < 8192,
          let obj = try JSONSerialization.jsonObject(with:data) as? [String: Any] else { throw OwnerError.denied }
    return obj
}
private func verifyProvider(_ c: Challenge) throws {
    let who = try provider("/user", jq:"{id:(.id|tostring)}")
    guard who["id"] as? String == c.account_id else { throw OwnerError.denied }
    for name in Set(c.grants.map(\.repository)).sorted() {
        let r = try provider("/repos/"+name, jq:"{id:(.id|tostring),full_name,admin:.permissions.admin}")
        guard let expected = c.grants.first(where: { $0.repository == name }),
              r["id"] as? String == expected.repository_id,
              (r["full_name"] as? String)?.lowercased() == name, r["admin"] as? Bool == true else { throw OwnerError.denied }
    }
    try c.checkTime()
}

@MainActor private func message(_ title: String, _ body: String) {
    let a = NSAlert(); a.messageText=title; a.informativeText=body; a.runModal()
}
@MainActor private func confirm(_ title: String, _ body: String, action: String) -> Bool {
    let a = NSAlert(); a.messageText=title; a.alertStyle = .warning
    let view = NSTextView(frame:NSRect(x:0,y:0,width:680,height:420))
    view.string=body; view.isEditable=false; view.isSelectable=true
    view.font=NSFont.monospacedSystemFont(ofSize:12,weight:.regular)
    view.isVerticallyResizable=true; view.isHorizontallyResizable=false
    view.autoresizingMask=[.width]; view.textContainer?.widthTracksTextView=true
    view.maxSize=NSSize(width:CGFloat.greatestFiniteMagnitude,height:CGFloat.greatestFiniteMagnitude)
    let scroll=NSScrollView(frame:NSRect(x:0,y:0,width:680,height:420))
    scroll.hasVerticalScroller=true; scroll.documentView=view; a.accessoryView=scroll
    a.addButton(withTitle:"Cancel")
    a.addButton(withTitle:action)
    return a.runModal() == .alertSecondButtonReturn
}
@MainActor private func save(_ data: Data, name: String) throws {
    let panel=NSSavePanel(); panel.nameFieldStringValue=name
    guard panel.runModal() == .OK, let url=panel.url else { throw OwnerError.denied }
    // Exclusive creation with private mode at open time, not chmod after write.
    let fd = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { throw OwnerError.denied }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    do { try handle.write(contentsOf:data); try handle.synchronize(); try handle.close() }
    catch { try? handle.close(); throw error }
}
@MainActor private func selectChallenge() throws -> Data {
    let panel=NSOpenPanel(); panel.canChooseDirectories=false; panel.allowsMultipleSelection=false
    guard panel.runModal() == .OK, let url=panel.url else { throw OwnerError.denied }
    let attrs = try FileManager.default.attributesOfItem(atPath:url.path)
    guard attrs[.type] as? FileAttributeType == .typeRegular,
          let size=attrs[.size] as? NSNumber, size.intValue <= 65536 else { throw OwnerError.invalid }
    let f=try FileHandle(forReadingFrom:url); defer { try? f.close() }
    let data=try f.read(upToCount:65537) ?? Data()
    guard data.count <= 65536 else { throw OwnerError.invalid }
    return data
}
@MainActor private func authenticate(_ reason: String) async throws -> LAContext {
    let context=LAContext()
    context.localizedReason=reason
    guard try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason:reason) else { throw OwnerError.denied }
    return context
}

@main struct RemoteOwnerSigner {
    @MainActor static func main() async {
        // No command-line enrollment/signing mode. A fixed, keyless
        // interoperability check is kept separate from the GUI.
        if CommandLine.arguments == [CommandLine.arguments[0], "--check-fixture"] {
            do {
                let row:[String:Any] = ["repository":"owner/repo","repository_id":"123","device_id":"mac","access":"write","reviewer":true,"enrollment_id":"mac-g1","generation":1,"expires_at":900000,"certificate_sha256":String(repeating:"b",count:64)]
                let object:[String:Any] = ["schema":1,"operation":operation,"audience":"fixture-vps","image_digest":"sha256:"+String(repeating:"a",count:64),"account_id":"42","tenant_id":"tenant","nonce":String(repeating:"c",count:64),"issued_at":100000,"expires_at":400000,"plan_sha256":String(repeating:"d",count:64),"port":18443,"grants":[row]]
                let c=try Challenge.parse(JSONSerialization.data(withJSONObject:object))
                print(sha(try c.bytes()))
            } catch { exit(2) }
            return
        }
        guard CommandLine.arguments.count == 1 else { exit(2) }
        let app=NSApplication.shared
        app.setActivationPolicy(.regular); app.activate(ignoringOtherApps:true)
        do {
            let accessGroup=try group()
            let action=NSAlert()
            action.messageText="CodePilot Remote Owner"
            action.informativeText="Native owner operation. No automatic enrollment or remote deployment."
            action.addButton(withTitle:"Cancel")
            action.addButton(withTitle:"Review deployment challenge")
            action.addButton(withTitle:"Enroll / export public identity")
            let selected=action.runModal()
            if selected == .alertThirdButtonReturn {
                guard confirm("Owner signing identity", "Create or export the public part of the dedicated Secure Enclave signing identity. The private key is never exported. VPS trust enrollment is a separate Owner operation.",action:"Continue") else { return }
                let context=try await authenticate("Confirm the CodePilot owner signing identity")
                defer { context.invalidate() }
                let key:SecKey
                if let current=try existingKey(accessGroup,context:context) { key=current }
                else { key=try createKey(accessGroup,context:context) }
                let spki=try publicSPKI(key)
                try save(spki,name:"remote-owner-public.der")
                message("Public identity exported","SHA-256: "+sha(spki))
            } else if selected == .alertSecondButtonReturn {
                let data=try selectChallenge()
                let c=try Challenge.parse(data)
                try c.checkTime()
                try verifyProvider(c)
                let canonical=try c.bytes()
                // Render the exact parsed, typed values used in the signature,
                // not a second interpretation of the source JSON.
                let encoder=JSONEncoder()
                encoder.outputFormatting=[.prettyPrinted,.sortedKeys,.withoutEscapingSlashes]
                let full=try encoder.encode(c)
                guard let preview=String(data:full,encoding:.utf8),
                      confirm("Approve exactly this deployment",preview+"\n\nChallenge SHA-256: "+sha(canonical),action:"Approve and authenticate") else { return }
                try c.checkTime()
                try verifyProvider(c)
                let context=try await authenticate("Sign the exact reviewed CodePilot deployment plan")
                defer { context.invalidate() }
                guard let key=try existingKey(accessGroup,context:context) else { throw OwnerError.unavailable }
                try c.checkTime()
                var error:Unmanaged<CFError>?
                guard let sig=SecKeyCreateSignature(key,.ecdsaSignatureMessageX962SHA256,canonical as CFData,&error) as Data?
                else { throw OwnerError.denied }
                try c.checkTime()
                let approval=try JSONSerialization.data(withJSONObject:["challenge_sha256":sha(canonical),"signature":sig.base64EncodedString()],options:[.sortedKeys])
                try save(approval,name:"remote-owner-approval.json")
                message("Approval saved","Only the exact reviewed challenge was signed. The VPS independently validates and consumes it.")
            }
        } catch {
            message("Owner operation not completed","Approval was denied, expired, unavailable, or failed validation. No deployment was performed.")
        }
    }
}
