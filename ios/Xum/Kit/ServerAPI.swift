import Foundation

struct ServerSession: Identifiable {
    let id: String
    let label: String
    let createdAt: Date
    let lastUsedAt: Date
    let isCurrent: Bool
}

extension APIClient {
    func serverSessions() async throws -> [ServerSession] {
        let result = try await call("serverAuth/listSessions")
        guard let rows = result.array ?? result["sessions"]?.array else { throw APIError.decoding }
        return rows.compactMap { row in
            guard let id = row["id"]?.string else { return nil }
            return ServerSession(id: id, label: row["label"]?.string ?? "Session",
                                 createdAt: Date(timeIntervalSince1970: (row["createdAtMs"]?.double ?? 0) / 1000),
                                 lastUsedAt: Date(timeIntervalSince1970: (row["lastUsedAtMs"]?.double ?? 0) / 1000),
                                 isCurrent: row["isCurrent"]?.bool == true)
        }
    }

    @discardableResult
    func revokeSession(id: String) async throws -> Bool {
        try await call("serverAuth/revokeSession", ["sessionId": .string(id)])["removed"]?.bool != false
    }

    func revokeOtherSessions() async throws {
        try await call("serverAuth/revokeOtherSessions")
    }

    func apiServerStatus() async throws -> (listening: String?, networkBaseURLs: [URL], token: String?) {
        let status = try await call("server/getApiServerStatus")
        let port = status["port"]?.int
        let listening = status["bindHost"]?.string.map { host in port.map { "\(host):\($0)" } ?? host }
        let urls = status["networkBaseUrls"]?.array?.compactMap { $0.string.flatMap(ServerAddress.parse) } ?? []
        return (listening, urls, status["token"]?.string)
    }
}
