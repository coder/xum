import Foundation

/// Settings > Models > Model Classes (ModelClassesEditor.tsx, useModelClasses.ts and
/// skillModelClasses.ts): a skill bound to a class runs on the class's model. A class value is
/// written in one-shot syntax, a model alias or id with an optional level: "haiku+0".
enum ModelClassSettings {
    /// CANONICAL_MODEL_CLASSES: the fixed slots. Other names are edited in config.json only.
    static let canonical = ["large", "medium", "small"]

    struct Target: Equatable {
        let model: String
        let thinking: SlashCommands.ThinkingInput?
    }

    static func map(_ config: JSONValue?) -> [String: String] {
        config?["modelClasses"]?.object?.compactMapValues(\.string) ?? [:]
    }

    static func custom(_ map: [String: String]) -> [(name: String, value: String)] {
        map.filter { !canonical.contains($0.key) }.sorted { $0.key < $1.key }.map { ($0.key, $0.value) }
    }

    /// splitModelClassValue: the suffix is the text after the last "+", and only when it is a
    /// thinking token. A custom provider's model id can hold a "+" of its own ("proxy:model+v2").
    static func split(_ value: String) -> (model: String, suffix: String?) {
        guard let plus = value.lastIndex(of: "+") else { return (value, nil) }
        let suffix = String(value[value.index(after: plus)...])
        guard SlashCommands.ThinkingInput.parse(suffix) != nil else { return (value, nil) }
        return (String(value[..<plus]), suffix)
    }

    /// parseModelClassValue: nil when the model part names no model.
    static func parse(_ value: String) -> Target? {
        let (part, suffix) = split(value.trimmed)
        guard let model = ModelIdentity.normalizeModelInput(part) else { return nil }
        return Target(model: model, thinking: suffix.flatMap(SlashCommands.ThinkingInput.parse))
    }

    static func build(_ model: String, _ suffix: String?) -> String { suffix.map { "\(model)+\($0)" } ?? model }

    /// getThinkingPolicyForModel: a "Treat as" mapping decides the levels.
    static func levels(_ model: String, _ providers: JSONValue?) -> [ThinkingLevel] {
        ThinkingPolicy.allowedLevels(for: ModelIdentity.resolveModelForMetadata(model, providers: providers))
    }

    /// The level the row shows: a numeric suffix as the level it means on the class's model.
    static func level(_ target: Target, _ providers: JSONValue?) -> ThinkingLevel? {
        target.thinking?.resolve(for: ModelIdentity.resolveModelForMetadata(target.model, providers: providers))
    }

    /// The value after picking another model. A numeric suffix is relative to the model, so it
    /// stays; a named level stays when the new model has it. The suffix of a value that did not
    /// parse is dropped, so the pick repairs the row.
    static func pickingModel(_ raw: String?, _ model: String, _ providers: JSONValue?) -> String {
        guard let raw, let thinking = parse(raw)?.thinking else { return model }
        if case .level(let level) = thinking, !levels(model, providers).contains(level) { return model }
        return build(model, split(raw.trimmed).suffix)
    }

    /// withModelClassThinking: the model part stays as written, so an alias keeps following the
    /// model it names.
    static func pickingLevel(_ raw: String, _ level: ThinkingLevel?) -> String {
        build(split(raw.trimmed).model, level?.rawValue)
    }

    /// One class per call: the server merges it, so another client's class is never overwritten.
    static func call(_ name: String, _ value: String?) -> SettingsCall {
        SettingsCall("config/updateModelClass", ["className": .string(name), "model": value.map { .string($0) } ?? .null])
    }
}
