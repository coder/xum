import Foundation

// Temporary stand-in for the ThinkingPolicy lane's port of src/common/utils/thinking/policy.ts.
// Deleted when that commit is cherry-picked.
enum ThinkingPolicy {
    static func allowedLevels(for modelId: String) -> [ThinkingLevel] { ThinkingLevel.allCases }

    static func clamp(_ level: ThinkingLevel, for modelId: String) -> ThinkingLevel {
        let allowed = allowedLevels(for: modelId)
        if allowed.contains(level) { return level }
        let order = ThinkingLevel.allCases
        let i = order.firstIndex(of: level) ?? 0
        return allowed.min { abs((order.firstIndex(of: $0) ?? 0) - i) < abs((order.firstIndex(of: $1) ?? 0) - i) } ?? level
    }
}
