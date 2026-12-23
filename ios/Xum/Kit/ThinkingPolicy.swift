import Foundation

/// Port of the web app's thinking-level policy (src/common/utils/thinking/policy.ts):
/// which thinking levels a model accepts, and how a requested level clamps onto
/// that set. Pure logic over the model id; unlike the web version this takes no
/// provider configuration, so configured model aliases are not resolved here.
enum ThinkingPolicy {
    static let allLevels: [ThinkingLevel] = [.off, .low, .medium, .high, .xhigh, .max]

    /// Shared fallback policy for models without an explicit rule (DEFAULT_THINKING_POLICY).
    private static let defaultPolicy: [ThinkingLevel] = [.off, .low, .medium, .high]

    private static let openaiGptTiers: Set<String> = [
        "gpt-6-astra", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra",
    ]
    private static let openaiRejectsNoneTiers: Set<String> = [
        "gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra",
    ]

    /// Levels the model accepts, ordered off, low, medium, high, xhigh, max. Never empty.
    static func allowedLevels(for modelId: String) -> [ThinkingLevel] {
        serverLevels(modelId) ?? explicitPolicy(modelId) ?? defaultPolicy
    }

    private static func serverLevels(_ modelId: String) -> [ThinkingLevel]? {
        let levels = ModelInfo.shared.facts.thinkingLevels[ModelIdentity.normalizeToCanonical(modelId)]?.compactMap(ThinkingLevel.init)
        return levels?.isEmpty == false ? levels : nil
    }

    /// The level to use when `level` is not allowed for the model: above the model's
    /// maximum clamps down, below its minimum clamps up, otherwise the closest allowed
    /// level by order wins. Matches enforceThinkingPolicy, including its binary-ladder
    /// rule where legacy low/medium meant "on".
    static func clamp(_ level: ThinkingLevel, for modelId: String) -> ThinkingLevel {
        let allowed = allowedLevels(for: modelId)
        if allowed.contains(level) {
            return level
        }
        // Legacy low/medium meant "on" for the binary grok-4-1-fast ladder, not nearest-to-off.
        if allowed == [.off, .high] {
            return .high
        }
        let ordered = allowed.sorted { index($0) < index($1) }
        let minAllowed = ordered.first ?? .off
        let maxAllowed = ordered.last ?? minAllowed
        let requested = index(level)
        if requested <= index(minAllowed) {
            return minAllowed
        }
        if requested >= index(maxAllowed) {
            return maxAllowed
        }
        return ordered.reduce(minAllowed) { nearest, level in
            abs(index(level) - requested) < abs(index(nearest) - requested) ? level : nearest
        }
    }

    /// thinking.ts openaiSupportsProMode: every GPT tier and the GPT-5.6 family serve
    /// `reasoning.mode: "pro"`, the same set that has the native max effort.
    static func openaiSupportsProMode(_ modelString: String) -> Bool {
        openaiSupportsNativeMaxEffort(stripPrefixes(modelString))
    }

    /// policy.ts hasExplicitThinkingPolicy over an already-resolved metadata model.
    static func hasExplicitPolicy(_ modelId: String) -> Bool {
        explicitPolicy(modelId) != nil || serverLevels(modelId).map { $0 != defaultPolicy } == true
    }

    /// policy.ts getDefaultMinimumThinkingLevel over an already-resolved metadata model.
    static func defaultMinimum(_ modelId: String) -> ThinkingLevel {
        let policy = allowedLevels(for: modelId)
        if policy.count == 2, policy[0] == .off { return .off }
        if policy[0] == .off, matches("(?:^|\\.)claude-haiku-", in: stripPrefixes(modelId)) { return .off }
        return hasExplicitPolicy(modelId) ? .medium : .off
    }

    /// policy.ts getAvailableThinkingLevels: the capability at or above `minimum`, else its
    /// highest level.
    static func available(_ modelId: String, minimum: ThinkingLevel?) -> [ThinkingLevel] {
        let capability = allowedLevels(for: modelId)
        guard let minimum else { return capability }
        let filtered = capability.filter { index($0) >= index(minimum) }
        if !filtered.isEmpty { return filtered }
        return capability.max { index($0) < index($1) }.map { [$0] } ?? capability
    }

    /// thinking.ts getThinkingOptionLabel: xhigh and max read as "xhigh" only where the model
    /// has a native xhigh effort distinct from max; otherwise both read as "max".
    static func optionLabel(_ level: ThinkingLevel, model: String) -> String {
        guard level == .xhigh || level == .max else { return level.label }
        let bare = stripPrefixes(model)
        let lower = model.trimmingCharacters(in: .whitespaces).lowercased()
        let isOpenAI = lower.hasPrefix("openai:")
            || lower.replacingOccurrences(of: "^[a-z0-9_-]+:\\s*", with: "", options: .regularExpression).hasPrefix("openai/")
        let xhigh: Bool
        let served = serverLevels(model) ?? []
        if openaiSupportsNativeMaxEffort(bare) || (served.contains(.xhigh) && served.contains(.max)) {
            xhigh = level == .xhigh
        } else if isOpenAI {
            xhigh = true
        } else {
            xhigh = level == .xhigh && (anthropicSupportsNativeXhigh(bare)
                || matches("^grok-4\\.[67](?:$|-)", in: bare)
                || matches("^muse-wonder-\\d+(?:\\.\\d+)*$", in: bare)
                || matches("^gemini-4-(?:neon|hydrogen)(?:$|-)", in: bare))
        }
        return xhigh ? ThinkingLevel.xhigh.label : ThinkingLevel.max.label
    }

    private static func index(_ level: ThinkingLevel) -> Int {
        allLevels.firstIndex(of: level) ?? 0
    }

    private static func explicitPolicy(_ modelString: String) -> [ThinkingLevel]? {
        let bare = stripPrefixes(modelString)
        // Claude Sonnet 5.5 rejects disabled thinking too, but its "off" maps to
        // between_tools, so it keeps every level. Checked before the always-thinking rule.
        if matches("claude-sonnet-5-5(?:-(?:\\d{8}|\\d{4}-\\d{2}-\\d{2}))?(?![\\w-])", in: bare) {
            return allLevels
        }
        if anthropicRejectsDisabledThinking(bare)
            || openaiRejectsDisabledReasoning(bare)
            || matches("^muse-wonder-\\d+(?:\\.\\d+)*$", in: bare) {
            return [.low, .medium, .high, .xhigh, .max]
        }
        // Opus 4.7+, Sonnet 5+, Haiku 5.5+ and Fable/Mythos support native xhigh effort.
        if anthropicSupportsNativeXhigh(bare) {
            return allLevels
        }
        if bare.contains("opus-4-6") || bare.contains("sonnet-4-6") {
            return [.off, .low, .medium, .high, .xhigh]
        }
        // GPT-6 Luna and the GPT-5.6 family support disabled reasoning and native max.
        if openaiSupportsNativeMaxEffort(bare) {
            return allLevels
        }
        // Gemini 3.8 Flash rejects minimal and Gemini 4 Argon/Carbon/Neon/Hydrogen have
        // no minimal level, so thinking cannot be disabled; Neon/Hydrogen add native xhigh.
        if isGeminiNoOff(bare) {
            return matches("^gemini-4-(?:neon|hydrogen)(?:$|-)", in: bare)
                ? [.low, .medium, .high, .xhigh]
                : [.low, .medium, .high]
        }
        // Older Gemini Flash chat models expose minimal as "off".
        if isGeminiFlashThinkingLevel(bare) {
            return [.off, .low, .medium, .high]
        }
        // Gemini 3 Pro supports only low and high reasoning.
        if bare.contains("gemini-3") {
            return [.low, .high]
        }
        // Grok 4.1 Fast switches reasoning variants instead of graded effort.
        if bare == "grok-4-1-fast" {
            return [.off, .high]
        }
        if matches("^grok-4\\.[67](?:$|-)", in: bare) {
            return [.low, .medium, .high, .xhigh]
        }
        if matches("^grok-4\\.[567](?:$|-)", in: bare) {
            return [.low, .medium, .high]
        }
        if isGlm53(bare) {
            return [.low, .high, .max]
        }
        if bare == "kimi-k3" {
            return [.max]
        }
        return nil
    }

    private static func anthropicRejectsDisabledThinking(_ bare: String) -> Bool {
        matches("claude-(?:fable|mythos)-", in: bare)
            || matches("claude-(?:opus|sonnet)-5-[56](?:-(?:\\d{8}|\\d{4}-\\d{2}-\\d{2}))?(?![\\w-])", in: bare)
    }

    private static func anthropicSupportsNativeXhigh(_ bare: String) -> Bool {
        matches("claude-opus-(?:4-(?:[7-9]|\\d{2,})|[5-9]|\\d{2,})", in: bare)
            || matches("claude-sonnet-(?:[5-9]|\\d{2,})", in: bare)
            || matches("claude-haiku-(?:[5-9]|\\d{2,})", in: bare)
            || matches("claude-(?:fable|mythos)-", in: bare)
    }

    private static func openaiRejectsDisabledReasoning(_ bare: String) -> Bool {
        openaiGptTier(bare).map { openaiRejectsNoneTiers.contains($0) } ?? false
    }

    private static func openaiSupportsNativeMaxEffort(_ bare: String) -> Bool {
        openaiGptTier(bare) != nil
            || matches("^gpt-5\\.6(?:-(?:sol|terra|luna))?(?:-\\d{4}-\\d{2}-\\d{2}|-\\d{8})?$", in: bare)
    }

    static func openaiGptTier(_ bare: String) -> String? {
        let id = bare.replacingOccurrences(
            of: "-(?:\\d{4}-\\d{2}-\\d{2}|\\d{8})$", with: "", options: .regularExpression)
        return openaiGptTiers.contains(id) ? id : nil
    }

    private static func isGeminiNoOff(_ bare: String) -> Bool {
        (bare.hasPrefix("gemini-3.8-flash") && !bare.hasPrefix("gemini-3.8-flash-lite"))
            || matches("^gemini-4-(?:argon|carbon|neon|hydrogen)", in: bare)
    }

    private static func isGeminiFlashThinkingLevel(_ bare: String) -> Bool {
        func flashTier(_ prefix: String) -> Bool {
            bare.hasPrefix(prefix) && !bare.hasPrefix(prefix + "-lite")
        }
        // The 3 tier anchors on the dash, so "gemini-3-flashx" stays outside it.
        return ((bare == "gemini-3-flash" || bare.hasPrefix("gemini-3-flash-"))
            && !bare.hasPrefix("gemini-3-flash-lite"))
            || flashTier("gemini-3.5-flash")
            || flashTier("gemini-3.6-flash")
            || flashTier("gemini-3.7-flash")
    }

    private static func isGlm53(_ bare: String) -> Bool {
        // Deployment tags (quantization, format) match; named variants (FlashX, Air,
        // Turbo) are plain words and stay unmatched.
        matches("^glm-5\\.3(?:-flash)?(?:$|[-:](?:latest|gguf|mlx|awq|gptq|mtp|[a-z]*\\d))", in: bare)
    }

    private static func matches(_ pattern: String, in s: String) -> Bool {
        s.range(of: pattern, options: .regularExpression) != nil
    }

    /// Strips a `provider:` prefix and one upstream-provider path segment that
    /// proxies encode, so `openrouter:openai/gpt-6-astra` becomes `gpt-6-astra`.
    static func stripPrefixes(_ modelString: String) -> String {
        var s = modelString.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let r = s.range(of: "^[a-z0-9_-]+:\\s*", options: .regularExpression) {
            s.removeSubrange(r)
        }
        if let r = s.range(of: "^[a-z0-9_-]+/", options: .regularExpression) {
            s.removeSubrange(r)
        }
        return s
    }
}
