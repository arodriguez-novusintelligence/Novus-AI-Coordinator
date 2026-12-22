import CryptoKit
import AppKit
import Foundation
import Security
import LocalAuthentication

// Ejecutable local de confianza. Una invocación por operación, sin reutilizar LAContext.
func fail() -> Never {
    FileHandle.standardError.write(Data("No se pudo confirmar con Touch ID.\n".utf8))
    exit(1)
}

func fingerprint(_ text: String) -> String {
    SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
}

func isFresh(_ at: Int64, now: Double) -> Bool {
    (-5000..<60000).contains(now - Double(at))
}

func review(_ input: Data) -> (Data, String) {
    guard input.count <= 131072,
          let parts = try? JSONDecoder().decode([String].self, from: input),
          parts.count == 3 else { fail() }
    let data = Data(parts[0].utf8)
    guard data.count <= 2048,
          let fields = try? JSONSerialization.jsonObject(with: data) as? [Any],
          fields.count == 11, fields[0] as? String == "NAC-v1",
          let host = fields[1] as? String, let project = fields[2] as? String,
          let op = fields[3] as? String, ["approve_job","revoke_job","attest_review"].contains(op),
          let job = fields[4] as? String, let taskID = fields[5] as? String,
          let at = fields[8] as? Int64,
          isFresh(at, now: (Date().timeIntervalSince1970 * 1000).rounded(.down)),
          let revision = fields[9] as? String, let evidence = fields[10] as? String,
          fields[6] as? String == fingerprint(parts[2]),
          fields[7] as? String == fingerprint(parts[1]),
          let binding = try? JSONSerialization.jsonObject(with: Data(parts[1].utf8)) as? NSDictionary,
          let task = try? JSONSerialization.jsonObject(with: Data(parts[2].utf8)) as? NSDictionary,
          let embedded = binding["task"] as? NSDictionary, embedded == task,
          let branch = binding["branch"] as? String,
          binding["head"] as? String == revision, task["revision"] as? String == revision,
          revision.range(of: "^[0-9a-f]{40}$", options: .regularExpression) != nil,
          (task["kind"] as? String == "review" ||
           (task["kind"] as? String == "change" && task["branch"] as? String == branch)),
          (op == "attest_review" ? evidence.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil : evidence.isEmpty)
    else { fail() }
    for value in [host, project, job, taskID, branch] {
        guard !value.isEmpty, value.utf8.count <= 255,
              value.utf8.allSatisfy({ $0 >= 33 && $0 <= 126 }) else { fail() }
    }
    guard !parts[1].unicodeScalars.contains(where: {
        [.format, .control, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory)
    }) else { fail() }
    return (data, """
    \(op) · \(host)
    Proyecto \(project)
    Tarea \(taskID)
    Trabajo \(job)
    Rama \(branch)
    SHA \(revision)
    Evidencia \(evidence)
    Plantilla completa
    \(parts[1])
    Mensaje que se firmará
    \(parts[0])
    """)
}

func uniqueKey<T>(_ keys: [T]) -> T? {
    keys.count == 1 ? keys.first : nil
}

func mayEnroll<T>(_ keys: [T]) -> Bool { keys.isEmpty }

#if VALIDATE_ONLY
guard isFresh(5000, now: 0), !isFresh(5001, now: 0),
      isFresh(0, now: 59999), !isFresh(0, now: 60000),
      mayEnroll([Int]()), !mayEnroll([1]), !mayEnroll([1, 2]),
      uniqueKey([Int]()) == nil, uniqueKey([1]) == 1,
      uniqueKey([1, 2]) == nil else { fail() }

_ = review(FileHandle.standardInput.readData(ofLength: 131073))
#else
guard let me = SecTaskCreateFromSelf(nil),
      let team = SecTaskCopyValueForEntitlement(me, "com.apple.developer.team-identifier" as CFString, nil) as? String,
      !team.isEmpty,
      let groups = SecTaskCopyValueForEntitlement(me, "keychain-access-groups" as CFString, nil) as? [String],
      groups == [team + ".com.novus.nac.presence"] else { fail() }
let group = groups[0]
let tag = Data("com.novus.nac.presence.v2".utf8)
let context = LAContext()
context.touchIDAuthenticationAllowableReuseDuration = 0
context.localizedFallbackTitle = ""
guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil),
      context.biometryType == .touchID else { fail() }
func matchingKeys() -> [SecKey] {
    let query: [CFString: Any] = [
        kSecUseDataProtectionKeychain: true, kSecAttrAccessGroup: group,
        kSecClass: kSecClassKey, kSecAttrApplicationTag: tag,
        kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrKeyClass: kSecAttrKeyClassPrivate,
        kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
        kSecUseAuthenticationContext: context, kSecReturnRef: true,
        kSecMatchLimit: kSecMatchLimitAll
    ]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return [] }
    guard status == errSecSuccess, let keys = result as? [SecKey],
          !keys.isEmpty else { fail() }
    return keys
}

let args = CommandLine.arguments
if args.count == 2 && args[1] == "enroll" {
    // Serializar altas de esta instalación. El cierre del proceso libera el bloqueo.
    let fd = open(Bundle.main.bundlePath, O_RDONLY | O_DIRECTORY)
    guard fd >= 0, flock(fd, LOCK_EX | LOCK_NB) == 0,
          mayEnroll(matchingKeys()) else { fail() }
    guard let acl = SecAccessControlCreateWithFlags(nil,
        kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        [.privateKeyUsage, .biometryCurrentSet], nil) else { fail() }
    let params: [CFString: Any] = [
        kSecUseDataProtectionKeychain: true,
        kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrKeySizeInBits: 256,
        kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
        kSecPrivateKeyAttrs: [
            kSecAttrAccessGroup: group, kSecAttrIsPermanent: true, kSecAttrApplicationTag: tag,
            kSecAttrAccessControl: acl
        ] as [CFString: Any]
    ]
    guard let key = SecKeyCreateRandomKey(params as CFDictionary,nil),
          let pub = SecKeyCopyPublicKey(key),
          let raw = SecKeyCopyExternalRepresentation(pub,nil) as Data?,
          raw.count == 65,
          let registered = uniqueKey(matchingKeys()),
          let registeredPub = SecKeyCopyPublicKey(registered),
          let stored = SecKeyCopyExternalRepresentation(registeredPub,nil) as Data?,
          stored == raw else { fail() }
    // Prefijo DER de SubjectPublicKeyInfo para un punto P-256 sin comprimir.
    let prefix = Data([0x30,0x59,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,
        0x02,0x01,0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x03,0x42,0x00])
    print((prefix + raw).base64EncodedString())
    exit(0)
}

guard args.count == 2, args[1] == "sign" else { fail() }
let input = FileHandle.standardInput.readData(ofLength: 131073)
let (data, summary) = review(input)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let alert = NSAlert()
alert.messageText = "Revisa la operación antes de usar Touch ID"
let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 580, height: 380))
scroll.hasVerticalScroller = true
let view = NSTextView(frame: scroll.contentView.bounds)
view.isEditable = false
view.isSelectable = true
view.isVerticallyResizable = true
view.textContainer?.widthTracksTextView = true
view.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
view.string = summary
scroll.documentView = view
alert.accessoryView = scroll
alert.addButton(withTitle: "Cancelar")
alert.addButton(withTitle: "Continuar con Touch ID")
app.activate(ignoringOtherApps: true)
guard alert.runModal() == .alertSecondButtonReturn else { fail() }
context.localizedReason = "Firmar la operación revisada en Novus AI Coordinator"
_ = review(input)
let keys = matchingKeys()
guard let key = uniqueKey(keys) else { fail() }
guard let signature = SecKeyCreateSignature(key,.ecdsaSignatureMessageX962SHA256,data as CFData,nil) else { fail() }
_ = review(input)
print((signature as Data).base64EncodedString())

#endif
