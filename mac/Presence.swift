import Foundation
import Security
import LocalAuthentication

// Ejecutable local de confianza. Una invocación por operación, sin reutilizar LAContext.
func fail() -> Never {
    FileHandle.standardError.write(Data("No se pudo confirmar con Touch ID.\n".utf8))
    exit(1)
}
let tag = Data("com.novus.nac.presence.v1".utf8)
let context = LAContext()
context.touchIDAuthenticationAllowableReuseDuration = 0
context.localizedFallbackTitle = ""
guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil),
      context.biometryType == .touchID else { fail() }
let args = CommandLine.arguments
if args.count == 2 && args[1] == "enroll" {
    guard let acl = SecAccessControlCreateWithFlags(nil,
        kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        [.privateKeyUsage, .biometryCurrentSet], nil) else { fail() }
    let params: [CFString: Any] = [
        kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrKeySizeInBits: 256,
        kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
        kSecPrivateKeyAttrs: [
            kSecAttrIsPermanent: true, kSecAttrApplicationTag: tag,
            kSecAttrAccessControl: acl
        ] as [CFString: Any]
    ]
    guard let key = SecKeyCreateRandomKey(params as CFDictionary,nil),
          let pub = SecKeyCopyPublicKey(key),
          let raw = SecKeyCopyExternalRepresentation(pub,nil) as Data?,
          raw.count == 65 else { fail() }
    // Prefijo DER de SubjectPublicKeyInfo para un punto P-256 sin comprimir.
    let prefix = Data([0x30,0x59,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,
        0x02,0x01,0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x03,0x42,0x00])
    print((prefix + raw).base64EncodedString())
    exit(0)
}
let data = FileHandle.standardInput.readDataToEndOfFile()
guard args.count == 2, args[1] == "sign", data.count <= 2048,
      let fields = try? JSONSerialization.jsonObject(with: data) as? [Any],
      fields.count == 11, fields[0] as? String == "NAC-v1",
      let op = fields[3] as? String, ["approve_job","revoke_job","attest_review"].contains(op),
      let job = fields[4] as? String, let task = fields[5] as? String,
      let project = fields[2] as? String, let binding = fields[7] as? String,
      let revision = fields[9] as? String, let evidence = fields[10] as? String else { fail() }
context.localizedReason = "\(op) · \(project) · \(task) · Git \(revision.prefix(10)) · plantilla \(binding.prefix(12)) · \(evidence.prefix(12)) · \(job)"
let query: [CFString: Any] = [
    kSecClass: kSecClassKey, kSecAttrApplicationTag: tag,
    kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClass: kSecAttrKeyClassPrivate,
    kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
    kSecUseAuthenticationContext: context, kSecReturnRef: true
]
var ref: CFTypeRef?
guard SecItemCopyMatching(query as CFDictionary, &ref) == errSecSuccess,
      let value = ref, CFGetTypeID(value) == SecKeyGetTypeID() else { fail() }
let key = value as! SecKey
guard let signature = SecKeyCreateSignature(key,.ecdsaSignatureMessageX962SHA256,data as CFData,nil) else { fail() }
print((signature as Data).base64EncodedString())
