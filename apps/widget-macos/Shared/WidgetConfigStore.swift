import Foundation
import Security

/// Shared configuration store between TokenTallyWidgetApp and TokenTallyWidgetExtension.
/// - Hub URL lives in App Group UserDefaults (falls back to `.standard` if unconfigured).
/// - Read-only HUB_READ_TOKEN lives in macOS Keychain (`kSecClassGenericPassword`), NEVER plaintext UserDefaults.
public enum WidgetConfigStore {
    /// Update the team prefix to match your Apple Developer Team ID when signing in Xcode,
    /// or leave as-is if using the same App Group string in both entitlements files.
    public static let appGroupId = "group.com.tokentally.widget"
    public static let defaultHubUrl = "http://127.0.0.1:8787"

    private static let hubUrlKey = "token_tally.hub_url"
    private static let keychainService = "com.tokentally.widget.read-token"
    private static let keychainAccount = "hub-read-token"

    private static var defaults: UserDefaults {
        UserDefaults(suiteName: appGroupId) ?? .standard
    }

    public static func loadHubUrl() -> String {
        let stored = defaults.string(forKey: hubUrlKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return stored.isEmpty ? defaultHubUrl : stored.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    public static func saveHubUrl(_ url: String) {
        let cleaned = url.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        defaults.set(cleaned.isEmpty ? defaultHubUrl : cleaned, forKey: hubUrlKey)
    }

    public static func loadReadToken() -> String? {
        if let token = copyKeychainToken(useDataProtection: true) {
            return token
        }
        return copyKeychainToken(useDataProtection: false)
    }

    @discardableResult
    public static func saveReadToken(_ token: String?) -> OSStatus {
        clearReadToken()
        guard let trimmed = token?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8) else {
            return errSecSuccess
        }

        let dpStatus = addKeychainToken(data: data, useDataProtection: true)
        if dpStatus == errSecSuccess {
            return dpStatus
        }
        // Fallback for local/unsigned builds where Data Protection Keychain returns errSecMissingEntitlement (-34018).
        return addKeychainToken(data: data, useDataProtection: false)
    }

    @discardableResult
    public static func clearReadToken() -> OSStatus {
        let s1 = deleteKeychainToken(useDataProtection: true)
        let s2 = deleteKeychainToken(useDataProtection: false)
        return s1 == errSecSuccess ? s1 : s2
    }

    private static func copyKeychainToken(useDataProtection: Bool) -> String? {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        if useDataProtection {
            query[kSecUseDataProtectionKeychain as String] = true
        }

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else {
            return nil
        }
        let token = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (token?.isEmpty ?? true) ? nil : token
    }

    private static func addKeychainToken(data: Data, useDataProtection: Bool) -> OSStatus {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
            kSecValueData as String: data
        ]
        if useDataProtection {
            query[kSecUseDataProtectionKeychain as String] = true
        }
        return SecItemAdd(query as CFDictionary, nil)
    }

    private static func deleteKeychainToken(useDataProtection: Bool) -> OSStatus {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount
        ]
        if useDataProtection {
            query[kSecUseDataProtectionKeychain as String] = true
        }
        return SecItemDelete(query as CFDictionary)
    }
}
