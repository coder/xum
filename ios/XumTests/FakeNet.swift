import Foundation
@testable import Xum

/// A fake network: `handler` answers by URL and request, nil means nothing listens there.
nonisolated func fakeNet(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, String)?) -> HTTPTransport {
    HTTPTransport { req in
        guard let (code, body) = try await handler(req) else { throw URLError(.cannotConnectToHost) }
        return (Data(body.utf8), HTTPURLResponse(url: req.url!, statusCode: code, httpVersion: nil, headerFields: nil)!)
    }
}
