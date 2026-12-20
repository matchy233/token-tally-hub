import Foundation

public enum HubApiError: LocalizedError, Sendable {
    case invalidUrl(String)
    case httpStatus(Int, String)
    case invalidResponse

    public var errorDescription: String? {
        switch self {
        case .invalidUrl(let raw):
            return "Invalid Hub URL: \(raw)"
        case .httpStatus(let code, let body):
            if code == 401 || code == 403 {
                return "Unauthorized (HTTP \(code)). Check HUB_READ_TOKEN."
            }
            return "Hub returned HTTP \(code): \(body.prefix(120))"
        case .invalidResponse:
            return "Invalid response from Token Tally Hub."
        }
    }
}

/// Minimal read-only client for Token Tally Hub `/api/v1/widget`.
public struct HubApiClient: Sendable {
    public let baseUrl: String
    public let readToken: String?
    public let timeoutSeconds: TimeInterval

    public init(
        baseUrl: String = WidgetConfigStore.loadHubUrl(),
        readToken: String? = WidgetConfigStore.loadReadToken(),
        timeoutSeconds: TimeInterval = 10
    ) {
        self.baseUrl = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.readToken = readToken
        self.timeoutSeconds = timeoutSeconds
    }

    public func fetchWidget(
        timeZone: String = TimeZone.current.identifier,
        quotaDays: Int = 30
    ) async throws -> WidgetPayload {
        guard var components = URLComponents(string: "\(baseUrl)/api/v1/widget"),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            throw HubApiError.invalidUrl(baseUrl)
        }

        components.queryItems = [
            URLQueryItem(name: "tz", value: timeZone),
            URLQueryItem(name: "quotaDays", value: String(min(90, max(1, quotaDays))))
        ]

        guard let url = components.url else {
            throw HubApiError.invalidUrl(baseUrl)
        }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeoutSeconds)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token = readToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw HubApiError.invalidResponse
        }
        guard (200...299).contains(http.statusCode) else {
            let text = String(data: data, encoding: .utf8) ?? ""
            throw HubApiError.httpStatus(http.statusCode, text)
        }

        let decoder = JSONDecoder()
        return try decoder.decode(WidgetPayload.self, from: data)
    }
}
