import path from "node:path";
import ts from "typescript";

/**
 * Shared helpers for the rules ported from anti-slop
 * (https://github.com/dmmulroy/anti-slop). The common theme: values whose
 * types are syntactically evident (literals, typed bindings) must not flow
 * into explicitly broad types (`unknown`, `object`, `Record<string, ...>`)
 * that discard that evidence — push type information into the compiler
 * instead of re-deriving it at runtime or re-asserting it later.
 *
 * Differences from upstream (which targets oxlint's ESTree): typescript-eslint
 * does not emit ParenthesizedExpression/TSParenthesizedType nodes, and the
 * module-level type-alias/interface environment resolution is omitted — it
 * only adds catches (alias-of-Record etc.), so skipping it cannot introduce
 * false positives. An AST census (2026-08) showed the omission has zero
 * effect here: only 4 broad aliases existed repo-wide (UnknownRecord,
 * LogFields, JsonRecord, MetaRecord), every assertion through them sat on
 * un-evident values (JSON.parse/fetch results) where the rules stay silent
 * by design, and upstream's resolution is file-local anyway so cross-file
 * aliases would remain invisible even with the full port. Revisit only if
 * broad local aliases become common.
 */

/**
 * Unwrap only the transparent wrappers (non-null, satisfies) while keeping
 * assertions intact — for walks that must see assertion nodes themselves.
 */
function unwrapPassthroughWrappers(expression) {
  let current = expression;
  while (current.type === "TSNonNullExpression" || current.type === "TSSatisfiesExpression") {
    current = current.expression;
  }
  return current;
}

/** Unwrap assertion-like wrappers to reach the underlying value expression. */
function unwrapAssertions(expression) {
  let current = expression;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSSatisfiesExpression"
  ) {
    current = current.expression;
  }
  return current;
}

/** Expressions whose type is syntactically established at the use site. */
function isKnownEvidenceExpression(expression) {
  const current = unwrapAssertions(expression);
  return (
    current.type === "ObjectExpression" ||
    current.type === "ArrayExpression" ||
    current.type === "ArrowFunctionExpression" ||
    current.type === "ClassExpression" ||
    current.type === "FunctionExpression" ||
    current.type === "NewExpression" ||
    current.type === "Literal" ||
    current.type === "TemplateLiteral" ||
    current.type === "UnaryExpression"
  );
}

function isEmptyObjectExpression(expression) {
  const current = unwrapAssertions(expression);
  return current.type === "ObjectExpression" && current.properties.length === 0;
}

function resolveVariable(sourceCode, identifier) {
  let scope = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) {
      return variable;
    }
    scope = scope.upper;
  }
  return null;
}

/**
 * True when a parameter, import or local declares the identifier's name as a value in its scope
 * chain. A type-only declaration (`interface Date`, `type AbortSignal = ...`) does not count:
 * TypeScript keeps types and values apart, so `Date.now()` still reads the host global.
 */
function isDeclaredLocally(sourceCode, identifier) {
  return resolveVariable(sourceCode, identifier)?.defs.some((def) => def.type !== "Type") ?? false;
}

/** The property name of `a.b` or of the static `a["b"]`; null for any other member. */
function memberName(node) {
  if (node.type !== "MemberExpression") return null;
  if (!node.computed) return node.property.name ?? null;
  return node.property.type === "Literal" && typeof node.property.value === "string"
    ? node.property.value
    : null;
}

/**
 * The built-in global `name`: the bare name when no parameter, import or local declares it, or
 * a member of the global object (`globalThis.name`, Node's `global.name`, or `global["name"]`).
 */
function isHostGlobal(sourceCode, node, name) {
  if (node.type === "Identifier") return node.name === name && !isDeclaredLocally(sourceCode, node);
  return (
    memberName(node) === name &&
    node.object.type === "Identifier" &&
    (node.object.name === "globalThis" || node.object.name === "global") &&
    !isDeclaredLocally(sourceCode, node.object)
  );
}

function variableDeclarator(variable) {
  if (variable.defs.length !== 1) {
    return null;
  }
  const definition = variable.defs[0];
  return definition.type === "Variable" && definition.node.type === "VariableDeclarator"
    ? definition.node
    : null;
}

/** A `const` binding that is never reassigned after initialization. */
function isStableConstVariable(variable, declarator) {
  return (
    declarator.parent.type === "VariableDeclaration" &&
    declarator.parent.kind === "const" &&
    variable.references.every((reference) => reference.init || !reference.isWrite())
  );
}

/** True when the expression's type is syntactically known, tracing through stable consts. */
function hasKnownEvidence(sourceCode, expression, visitedVariables = new Set()) {
  if (isKnownEvidenceExpression(expression)) {
    return true;
  }
  const unwrapped = unwrapAssertions(expression);
  if (unwrapped.type !== "Identifier") {
    return false;
  }
  const variable = resolveVariable(sourceCode, unwrapped);
  if (variable === null || visitedVariables.has(variable)) {
    return false;
  }
  const declarator = variableDeclarator(variable);
  if (
    declarator === null ||
    declarator.init === null ||
    !isStableConstVariable(variable, declarator)
  ) {
    return false;
  }
  visitedVariables.add(variable);
  return hasKnownEvidence(sourceCode, declarator.init, visitedVariables);
}

const TRANSPARENT_TYPE_WRAPPERS = new Set(["Readonly", "Partial", "Required", "NonNullable"]);

function typeReferenceName(type) {
  return type.type === "TSTypeReference" && type.typeName.type === "Identifier"
    ? type.typeName.name
    : null;
}

function typeArgumentsOf(typeReference) {
  // typescript-eslint v8 uses typeArguments; older versions used typeParameters.
  return (typeReference.typeArguments ?? typeReference.typeParameters)?.params ?? [];
}

function unwrapReadonlyOperator(type) {
  let current = type;
  while (current.type === "TSTypeOperator" && current.operator === "readonly") {
    current = current.typeAnnotation;
  }
  return current;
}

/**
 * Classify explicitly broad target types that discard evidence when a known
 * value flows into them. Returns a human-readable kind or null.
 */
function classifyWideningTarget(type) {
  const unwrapped = unwrapReadonlyOperator(type);
  if (unwrapped.type === "TSUnknownKeyword") {
    return "unknown";
  }
  if (unwrapped.type === "TSObjectKeyword") {
    return "object";
  }
  if (unwrapped.type === "TSTypeLiteral") {
    // Upstream also classifies non-empty literals without an index signature
    // ("anonymous object"), but inline object annotations are idiomatic here
    // (296 prod sites) and the assertion case is already restricted by
    // @typescript-eslint/consistent-type-assertions, so we treat them as safe.
    return unwrapped.members.some((member) => member.type === "TSIndexSignature")
      ? "open dictionary"
      : null;
  }
  if (unwrapped.type === "TSMappedType") {
    return "open dictionary";
  }
  const name = typeReferenceName(unwrapped);
  if (name === null) {
    return null;
  }
  if (TRANSPARENT_TYPE_WRAPPERS.has(name)) {
    const [inner] = typeArgumentsOf(unwrapped);
    return inner === undefined ? null : classifyWideningTarget(inner);
  }
  return name === "Record" ? "open dictionary" : null;
}

function isBroadRecordKeyType(type) {
  if (
    type.type === "TSStringKeyword" ||
    type.type === "TSNumberKeyword" ||
    type.type === "TSSymbolKeyword"
  ) {
    return true;
  }
  if (type.type === "TSUnionType") {
    return type.types.every(isBroadRecordKeyType);
  }
  return typeReferenceName(type) === "PropertyKey";
}

function isUnknownOrAnyType(type) {
  return type.type === "TSUnknownKeyword" || type.type === "TSAnyKeyword";
}

/** `Record<broad-key, unknown|any>` or an index-signature-only literal of the same shape. */
function isBroadRecordType(type) {
  const unwrapped = unwrapReadonlyOperator(type);
  const name = typeReferenceName(unwrapped);
  if (name === "Readonly") {
    const [inner] = typeArgumentsOf(unwrapped);
    return inner !== undefined && isBroadRecordType(inner);
  }
  if (name === "Record") {
    const parameters = typeArgumentsOf(unwrapped);
    return (
      parameters.length === 2 &&
      isBroadRecordKeyType(parameters[0]) &&
      isUnknownOrAnyType(parameters[1])
    );
  }
  if (unwrapped.type !== "TSTypeLiteral" || unwrapped.members.length !== 1) {
    return false;
  }
  const [member] = unwrapped.members;
  return (
    member.type === "TSIndexSignature" &&
    member.parameters.length === 1 &&
    isBroadRecordKeyType(member.parameters[0].typeAnnotation.typeAnnotation) &&
    isUnknownOrAnyType(member.typeAnnotation.typeAnnotation)
  );
}

/** Broad-type kinds used by no-widen-then-assert. */
function broadTypeKind(type) {
  const unwrapped = unwrapReadonlyOperator(type);
  if (unwrapped.type === "TSUnknownKeyword" || unwrapped.type === "TSAnyKeyword") {
    return "top";
  }
  if (unwrapped.type === "TSObjectKeyword") {
    return "object";
  }
  return isBroadRecordType(unwrapped) ? "record" : null;
}

const FUNCTION_BOUNDARY_TYPES = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
  "TSDeclareFunction",
  "TSEmptyBodyFunctionExpression",
]);

function functionBoundary(node) {
  let current = node.parent;
  while (current != null && current.type !== "Program") {
    if (FUNCTION_BOUNDARY_TYPES.has(current.type)) {
      return current;
    }
    current = current.parent;
  }
  return null;
}

/**
 * The repo's custom `local/*` rules. eslint.config.mjs registers them for ESLint, and
 * .oxlintrc.json loads them as an oxlint JS plugin.
 */
const localPlugin = {
  meta: { name: "local" },
  rules: {
    "no-required-member-typeof-guard": {
      meta: {
        type: "problem",
        docs: {
          description:
            'Disallow `typeof x.member === "function"` guards on members the type declares as required methods',
        },
        messages: {
          required:
            "`{{member}}` is a required method of `{{owner}}`, so this typeof guard can only fire for an incomplete test double. Complete the double (or make the member optional in the interface if it really is optional).",
        },
      },
      create(context) {
        // Production code gets real instances through DI; a typeof guard on a member the type
        // requires is dead there and hides wiring bugs by silently skipping work. Such guards
        // kept reappearing to tolerate partial test doubles (#4531, #4557).
        const services = context.sourceCode.parserServices;
        if (services?.program == null || services.esTreeNodeToTSNodeMap == null) {
          return {};
        }
        const checker = services.program.getTypeChecker();
        const isAlwaysCallable = (type) => {
          const parts = type.isUnion() ? type.types : [type];
          return parts.every(
            (part) =>
              (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void)) ===
                0 && part.getCallSignatures().length > 0
          );
        };
        return {
          BinaryExpression(node) {
            if (!["===", "!==", "==", "!="].includes(node.operator)) return;
            const typeofSide = node.left.type === "UnaryExpression" ? node.left : node.right;
            const literalSide = typeofSide === node.left ? node.right : node.left;
            if (typeofSide.type !== "UnaryExpression" || typeofSide.operator !== "typeof") return;
            if (literalSide.type !== "Literal" || literalSide.value !== "function") return;
            const member = typeofSide.argument;
            if (
              member.type !== "MemberExpression" ||
              member.computed ||
              member.optional ||
              member.property.type !== "Identifier"
            ) {
              return;
            }
            // Only injected dependencies (`this.<dep>[.<dep>...].<method>`): feature detection on
            // runtime/library objects (timers, fetch, streams) stays legitimate.
            // Also covers the widening-cast alias `const maybe = this.<dep> as Dep & { m?: ... }`.
            const isThisRooted = (expression) => {
              let current = expression;
              while (current.type === "MemberExpression" && !current.computed) {
                current = current.object;
              }
              return current.type === "ThisExpression" && expression.type !== "ThisExpression";
            };
            let receiverRooted = isThisRooted(member.object);
            if (!receiverRooted && member.object.type === "Identifier") {
              const variable = context.sourceCode
                .getScope(node)
                .references.concat(context.sourceCode.getScope(node).through)
                .find((reference) => reference.identifier === member.object)?.resolved;
              const init = variable?.defs[0]?.node?.init;
              receiverRooted = init?.type === "TSAsExpression" && isThisRooted(init.expression);
            }
            if (!receiverRooted) return;
            const objectType = checker.getTypeAtLocation(
              services.esTreeNodeToTSNodeMap.get(member.object)
            );
            // Untyped or loose receivers (any/unknown/index signatures) make the check meaningful.
            if (objectType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
            const symbol = checker.getPropertyOfType(objectType, member.property.name);
            if (symbol == null || (symbol.flags & ts.SymbolFlags.Optional) !== 0) return;
            const memberType = checker.getTypeOfSymbolAtLocation(
              symbol,
              services.esTreeNodeToTSNodeMap.get(member.property)
            );
            if (!isAlwaysCallable(memberType)) return;
            context.report({
              node,
              messageId: "required",
              data: {
                member: member.property.name,
                owner: checker.typeToString(objectType),
              },
            });
          },
        };
      },
    },
    "no-unsafe-child-process": {
      meta: {
        type: "problem",
        docs: {
          description: "Prevent unsafe child_process usage that can cause zombie processes",
        },
        messages: {
          unsafePromisifyExec:
            "Do not use promisify(exec) directly. Use DisposableExec wrapper with 'using' declaration to prevent zombie processes.",
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            // Ban promisify(exec)
            if (
              node.callee.type === "Identifier" &&
              node.callee.name === "promisify" &&
              node.arguments.length > 0 &&
              node.arguments[0].type === "Identifier" &&
              node.arguments[0].name === "exec"
            ) {
              context.report({
                node,
                messageId: "unsafePromisifyExec",
              });
            }
          },
        };
      },
    },
    "no-sync-fs-methods": {
      meta: {
        type: "problem",
        docs: {
          description: "Prevent synchronous filesystem operations",
        },
        messages: {
          syncFsMethod:
            "Do not use synchronous fs methods ({{method}}). Use async version instead: {{asyncMethod}}",
        },
      },
      create(context) {
        // Map of sync methods to their async equivalents
        const syncMethods = {
          statSync: "stat",
          readFileSync: "readFile",
          writeFileSync: "writeFile",
          readdirSync: "readdir",
          mkdirSync: "mkdir",
          unlinkSync: "unlink",
          rmdirSync: "rmdir",
          existsSync: "access or stat",
          accessSync: "access",
          copyFileSync: "copyFile",
          renameSync: "rename",
          chmodSync: "chmod",
          chownSync: "chown",
          lstatSync: "lstat",
          linkSync: "link",
          symlinkSync: "symlink",
          readlinkSync: "readlink",
          realpathSync: "realpath",
          truncateSync: "truncate",
          fstatSync: "fstat",
          appendFileSync: "appendFile",
        };

        return {
          MemberExpression(node) {
            // Only flag if it's a property access on 'fs' or imported fs methods
            if (
              node.property &&
              node.property.type === "Identifier" &&
              syncMethods[node.property.name] &&
              node.object &&
              node.object.type === "Identifier" &&
              (node.object.name === "fs" || node.object.name === "fsPromises")
            ) {
              context.report({
                node,
                messageId: "syncFsMethod",
                data: {
                  method: node.property.name,
                  asyncMethod: syncMethods[node.property.name],
                },
              });
            }
          },
        };
      },
    },
    // Limits: this rule follows the fs and fs/promises module objects (namespace, default,
    // `promises`, require) and the realpath names taken from them, and skips locals that shadow
    // them. It does not follow other aliases (`const f = fs`, an fs object passed as a
    // parameter), so `files.promises.realpath` on an injected HostFiles passes: the services'
    // Node layers route that member to the helper.
    "no-raw-realpath": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Resolve paths with realpathKeepingBackslash(Sync) from @/node/utils/fs, not fs.realpath",
        },
        messages: {
          raw:
            "{{what}} resolves another file under Bun: on POSIX, Bun's fs.realpath turns a " +
            "backslash in the path into a slash (`a\\b` resolves `a/b`), and Node keeps it. Use " +
            "realpathKeepingBackslash or realpathKeepingBackslashSync from @/node/utils/fs.",
        },
      },
      create(context) {
        const REALPATHS = new Set(["realpath", "realpathSync"]);
        const TS_WRAPPERS = new Set([
          "TSAsExpression",
          "TSNonNullExpression",
          "TSSatisfiesExpression",
          "TSTypeAssertion",
        ]);
        const isFsModule = (source) =>
          source?.type === "Literal" &&
          typeof source.value === "string" &&
          ["fs", "fs/promises"].includes(source.value.replace(/^node:/, ""));
        // `require("node:fs")`.
        const requiresFs = (node) =>
          node?.type === "CallExpression" &&
          isHostGlobal(context.sourceCode, node.callee, "require") &&
          isFsModule(node.arguments[0]);
        // Declaring identifiers of the fs and fs/promises module objects, fs.promises included.
        const moduleBindings = new Set();
        const found = [];
        // `fs`, `fs.promises`, `require("fs")` or `require("fs").promises`; an identifier is
        // checked once its binding is known.
        const fsObject = (node) => {
          // `(require("fs") as typeof fs)` or `fs!`: the cast or assertion keeps the object.
          if (TS_WRAPPERS.has(node.type)) return fsObject(node.expression);
          if (node.type === "Identifier") return { id: node };
          if (requiresFs(node)) return {};
          if (memberName(node) === "promises") return fsObject(node.object);
          return null;
        };
        const report = (node, what, object) => found.push({ node, what, object });
        const resolvesToModule = (id) =>
          resolveVariable(context.sourceCode, id)?.identifiers.some((def) =>
            moduleBindings.has(def)
          ) ?? false;
        return {
          ImportDeclaration(node) {
            if (node.importKind === "type" || !isFsModule(node.source)) return;
            for (const specifier of node.specifiers) {
              if (specifier.importKind === "type") continue;
              const imported =
                specifier.type === "ImportSpecifier"
                  ? (specifier.imported.name ?? specifier.imported.value)
                  : null;
              if (imported === null || imported === "default" || imported === "promises") {
                moduleBindings.add(specifier.local);
              } else if (REALPATHS.has(imported)) {
                report(specifier, imported);
              }
            }
          },
          // `import fs = require("node:fs")` (TypeScript import assignment).
          TSImportEqualsDeclaration(node) {
            if (
              node.importKind !== "type" &&
              node.moduleReference.type === "TSExternalModuleReference" &&
              isFsModule(node.moduleReference.expression)
            ) {
              moduleBindings.add(node.id);
            }
          },
          VariableDeclarator(node) {
            const init = node.init == null ? null : fsObject(node.init);
            if (init === null) return;
            if (node.id.type === "Identifier") {
              // `const fs = require("fs")`, not `const copy = fs`.
              if (init.id === undefined) moduleBindings.add(node.id);
              return;
            }
            if (node.id.type !== "ObjectPattern") return;
            for (const property of node.id.properties) {
              const key =
                property.type === "Property" && !property.computed
                  ? (property.key.name ?? property.key.value)
                  : null;
              if (REALPATHS.has(key)) report(property, key, init);
              else if (key === "promises" && property.value.type === "Identifier" && !init.id)
                moduleBindings.add(property.value);
            }
          },
          MemberExpression(node) {
            const name = memberName(node);
            if (!REALPATHS.has(name)) return;
            const object = fsObject(node.object);
            if (object !== null) report(node, `${name}`, object);
          },
          // Bindings are known only now: an import or require can follow the use.
          "Program:exit"() {
            for (const { node, what, object } of found) {
              if (object?.id !== undefined && !resolvesToModule(object.id)) continue;
              context.report({ node, messageId: "raw", data: { what: `fs.${what}` } });
            }
          },
        };
      },
    },
    "no-cross-boundary-imports": {
      meta: {
        type: "problem",
        docs: {
          description: "Enforce folder boundaries to prevent architectural violations",
        },
        messages: {
          browserToNode:
            "browser/ cannot import from node/. Move shared code to common/ or use IPC.",
          nodeToDesktop:
            "node/ cannot import from desktop/. Move shared code to common/ or use dependency injection.",
          nodeToCli: "node/ cannot import from cli/. Move shared code to common/.",
          cliToBrowser: "cli/ cannot import from browser/. Move shared code to common/.",
          desktopToBrowser: "desktop/ cannot import from browser/. Move shared code to common/.",
        },
      },
      create(context) {
        return {
          ImportDeclaration(node) {
            // Allow type-only imports (for DI patterns)
            if (node.importKind === "type") {
              return;
            }

            const sourceFile = context.filename;
            const importPath = node.source.value;

            // Extract folder from source file (browser, node, desktop, cli, common)
            const sourceFolderMatch = sourceFile.match(
              /\/src\/(browser|node|desktop|cli|common)\//
            );
            if (!sourceFolderMatch) return;
            const sourceFolder = sourceFolderMatch[1];

            // Extract folder from import target
            // Handle relative imports (e.g., '../node/...')
            let targetFolder = null;
            if (importPath.startsWith("../")) {
              const targetMatch = importPath.match(/\.\.\/(browser|node|desktop|cli|common)\//);
              if (targetMatch) {
                targetFolder = targetMatch[1];
              }
            } else if (importPath.startsWith("@/")) {
              // Handle alias imports (e.g., '@/node/...')
              const targetMatch = importPath.match(/@\/(browser|node|desktop|cli|common)\//);
              if (targetMatch) {
                targetFolder = targetMatch[1];
              }
            }

            if (!targetFolder) return;

            // Allow imports from common
            if (targetFolder === "common") return;

            // Check for violations
            if (sourceFolder === "browser" && targetFolder === "node") {
              context.report({
                node,
                messageId: "browserToNode",
              });
            } else if (sourceFolder === "node" && targetFolder === "desktop") {
              context.report({
                node,
                messageId: "nodeToDesktop",
              });
            } else if (sourceFolder === "node" && targetFolder === "cli") {
              context.report({
                node,
                messageId: "nodeToCli",
              });
            } else if (sourceFolder === "cli" && targetFolder === "browser") {
              context.report({
                node,
                messageId: "cliToBrowser",
              });
            } else if (sourceFolder === "desktop" && targetFolder === "browser") {
              context.report({
                node,
                messageId: "desktopToBrowser",
              });
            }
          },
        };
      },
    },
    "no-module-query-copy": {
      meta: {
        type: "problem",
        docs: {
          description:
            'Disallow loading a second copy of a repo module with a query specifier (`require("./x?real=1")`)',
        },
        schema: [
          {
            type: "object",
            properties: {
              // Repo-relative test path -> query specifiers it may still load.
              allow: {
                type: "object",
                additionalProperties: { type: "array", items: { type: "string" } },
              },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          copy: "\"{{specifier}}\" loads a second copy of a repo module. Bun's LCOV keeps only the last-loaded copy of a file, so in a shared CI shard this copy can replace the coverage that the module's own tests recorded (#6339). To get the real exports past a module mock, snapshot `{ ...RealModule }` from a static `import * as RealModule` at file scope, before the mock.module call.",
        },
      },
      create(context) {
        const allowed = new Set(
          context.options[0]?.allow?.[
            path.relative(context.cwd, context.filename).split(path.sep).join("/")
          ] ?? []
        );
        // Package specifiers (react-dnd?real=1) stay allowed: their coverage is not reported.
        // Asset loader queries (logo.svg?react) are the module's only specifier, not a copy.
        const isRepoQueryCopy = (specifier) => {
          const queryStart = specifier.indexOf("?");
          return (
            (specifier.startsWith("@/") ||
              specifier.startsWith("@shared/") ||
              specifier.startsWith(".")) &&
            queryStart !== -1 &&
            !/\.(svg|png|jpe?g|gif|webp|avif|ico|css|json|txt|md|html|wasm|woff2?|ttf)$/.test(
              specifier.slice(0, queryStart)
            )
          );
        };
        const check = (node, source) => {
          if (
            source?.type === "Literal" &&
            typeof source.value === "string" &&
            isRepoQueryCopy(source.value) &&
            !allowed.has(source.value)
          ) {
            context.report({ node, messageId: "copy", data: { specifier: source.value } });
          }
        };
        return {
          CallExpression(node) {
            if (node.callee.type === "Identifier" && node.callee.name === "require") {
              check(node, node.arguments[0]);
            }
          },
          ImportExpression(node) {
            check(node, node.source);
          },
          // Type-only imports and exports load nothing at runtime, whether the declaration
          // (`import type`) or every specifier (`import { type A, type B }`) is type-only.
          ImportDeclaration(node) {
            const typeOnly =
              node.importKind === "type" ||
              (node.specifiers.length > 0 &&
                node.specifiers.every((specifier) => specifier.importKind === "type"));
            if (!typeOnly) check(node, node.source);
          },
          ExportNamedDeclaration(node) {
            const typeOnly =
              node.exportKind === "type" ||
              (node.specifiers.length > 0 &&
                node.specifiers.every((specifier) => specifier.exportKind === "type"));
            if (!typeOnly) check(node, node.source);
          },
          ExportAllDeclaration(node) {
            if (node.exportKind !== "type") check(node, node.source);
          },
        };
      },
    },
    "no-host-imports": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow value imports of host modules (fs, os, net, child_process, electron, disk helpers, concrete runtimes) in agent-loop code",
        },
        schema: [
          {
            type: "object",
            properties: {
              // Canonical specifiers ("fs/promises", "@/node/utils/writeFileAtomic"), or a module
              // with the value exports that count as host access.
              modules: {
                type: "array",
                items: {
                  anyOf: [
                    { type: "string" },
                    {
                      type: "object",
                      properties: {
                        module: { type: "string" },
                        names: { type: "array", items: { type: "string" } },
                      },
                      required: ["module", "names"],
                      additionalProperties: false,
                    },
                  ],
                },
              },
              // Repo-relative file -> canonical specifiers it still imports (the debt of today).
              allow: {
                type: "object",
                additionalProperties: { type: "array", items: { type: "string" } },
              },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          host:
            '"{{module}}" gives host access. Get it from an Effect service ' +
            "(use one, or add one with a Node layer and a test layer), " +
            "not by an import in an agent-loop file.",
          stale:
            'This file no longer imports "{{module}}". Remove it from the local/no-host-imports allow map.',
        },
      },
      create(context) {
        const options = context.options[0] ?? {};
        const relFile = path.relative(context.cwd, context.filename).split(path.sep).join("/");
        const allowed = new Set(options.allow?.[relFile] ?? []);
        const whole = new Set();
        const named = new Map();
        for (const entry of options.modules ?? []) {
          if (typeof entry === "string") whole.add(entry);
          else named.set(entry.module, new Set(entry.names));
        }
        // One form per module: "node:" stripped, "@shared/" (an alias of "@/" in tsconfig.json)
        // and relative paths as "@/...", and no file extension on a repo module.
        const canonical = (specifier) => {
          // A Bun query or hash (`?fresh=1`) still loads the module itself.
          let module = specifier.replace(/[?#].*$/, "");
          if (module.startsWith("node:")) return module.slice("node:".length);
          if (module.startsWith("@shared/")) module = "@/" + module.slice("@shared/".length);
          if (module.startsWith(".")) {
            const abs = path.resolve(path.dirname(context.filename), module);
            const fromSrc = path
              .relative(path.join(context.cwd, "src"), abs)
              .split(path.sep)
              .join("/");
            module = "@/" + fromSrc;
          }
          return module.startsWith("@/") ? module.replace(/\.[cm]?[jt]sx?$/, "") : module;
        };
        const seen = new Set();
        // names: the value names taken from the module; null means the whole module.
        const check = (node, source, names) => {
          // A string literal, or a template literal without substitutions (`require(\`fs\`)`).
          const specifier =
            source?.type === "Literal"
              ? source.value
              : source?.type === "TemplateLiteral" && source.expressions.length === 0
                ? source.quasis[0].value.cooked
                : null;
          if (typeof specifier !== "string") return;
          const module = canonical(specifier);
          const hostNames = named.get(module);
          const isHost =
            whole.has(module) ||
            (hostNames !== undefined && (names === null || names.some((n) => hostNames.has(n))));
          if (!isHost) return;
          seen.add(module);
          if (!allowed.has(module)) context.report({ node, messageId: "host", data: { module } });
        };
        return {
          ImportDeclaration(node) {
            if (node.importKind === "type") return;
            const values = node.specifiers.filter((s) => s.importKind !== "type");
            if (node.specifiers.length > 0 && values.length === 0) return;
            const names = values.some((s) => s.type !== "ImportSpecifier")
              ? null
              : values.map((s) => s.imported.name ?? s.imported.value);
            check(node, node.source, node.specifiers.length === 0 ? null : names);
          },
          ExportNamedDeclaration(node) {
            if (node.source == null || node.exportKind === "type") return;
            // `export {} from "fs"` still loads the module: check it whole.
            if (node.specifiers.length === 0) return check(node, node.source, null);
            const values = node.specifiers.filter((s) => s.exportKind !== "type");
            if (values.length === 0) return;
            check(
              node,
              node.source,
              values.map((s) => s.local.name ?? s.local.value)
            );
          },
          ExportAllDeclaration(node) {
            if (node.exportKind !== "type") check(node, node.source, null);
          },
          ImportExpression(node) {
            check(node, node.source, null);
          },
          // `import fs = require("fs")` (TypeScript import assignment).
          TSImportEqualsDeclaration(node) {
            if (node.importKind === "type") return;
            if (node.moduleReference.type !== "TSExternalModuleReference") return;
            check(node, node.moduleReference.expression, null);
          },
          CallExpression(node) {
            if (node.callee.type === "Identifier" && node.callee.name === "require") {
              check(node, node.arguments[0], null);
            }
          },
          "Program:exit"(node) {
            for (const module of allowed) {
              if (!seen.has(module)) context.report({ node, messageId: "stale", data: { module } });
            }
          },
        };
      },
    },
    // Limits: this rule catches direct spellings (Date.now(), globalThis.setTimeout,
    // timers imports, require("timers")) and skips locals that shadow those names.
    // It does not follow aliases through variables, destructuring, Reflect, eval or
    // other dynamic access, so `const d = Date; d.now()` passes. Review catches those.
    "no-raw-clock": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow raw clock reads (Date.now(), Date(), new Date(), setTimeout(), setInterval(), AbortSignal.timeout()) in agent-loop code",
        },
        schema: [
          {
            type: "object",
            properties: {
              // Repo-relative file -> the exact number of raw clock reads it still has.
              allow: { type: "object", additionalProperties: { type: "integer", minimum: 1 } },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          raw:
            "{{what}} reads the host clock. Use the HostClock service (nowMs, setTimer) " +
            "so tests can drive loop time with the TestClock (agent loop refactor, phase 3).",
          lowerAllow:
            "This file has {{found}} raw clock reads, but its local/no-raw-clock allow entry " +
            "says {{allowed}}. Lower the entry, or remove it at 0.",
        },
      },
      create(context) {
        const relFile = path.relative(context.cwd, context.filename).split(path.sep).join("/");
        const allowed = context.options[0]?.allow?.[relFile] ?? 0;
        const found = [];
        const TIMERS = new Set(["setTimeout", "setInterval"]);
        const TIMER_MODULES = new Set(["timers", "timers/promises"]);
        // Declaring identifiers of the bindings that the "timers" and "timers/promises" modules
        // give: a timer under any name (`import { setTimeout as delay }`,
        // `const { setTimeout: delay } = require(...)`), or the module itself (`import * as
        // timers`, `import timers = require(...)`, `const timers = require(...)`).
        const timerBindings = new Set();
        const moduleBindings = new Set();
        const isTimerModule = (source) =>
          source?.type === "Literal" &&
          typeof source.value === "string" &&
          TIMER_MODULES.has(source.value.replace(/^node:/, ""));
        // `require("node:timers")` or `await import("node:timers")`.
        const loadsTimers = (node) =>
          (node?.type === "CallExpression" &&
            isHostGlobal(context.sourceCode, node.callee, "require") &&
            node.callee.type === "Identifier" &&
            isTimerModule(node.arguments[0])) ||
          (node?.type === "AwaitExpression" &&
            node.argument.type === "ImportExpression" &&
            isTimerModule(node.argument.source));
        const hostGlobal = (node, name) => isHostGlobal(context.sourceCode, node, name);
        // A call whose callee needs its binding checked at the end: `id` must resolve to one of
        // `bindings`, so a parameter or local that shadows the import is not a timer.
        const viaBinding = (node, what, id, bindings) =>
          found.push({ node, what, check: { id, bindings } });
        const resolvesTo = ({ id, bindings }) =>
          resolveVariable(context.sourceCode, id)?.identifiers.some((def) => bindings.has(def)) ??
          false;
        return {
          ImportDeclaration(node) {
            if (node.importKind === "type" || !isTimerModule(node.source)) return;
            for (const specifier of node.specifiers) {
              const imported =
                specifier.type === "ImportSpecifier"
                  ? (specifier.imported.name ?? specifier.imported.value)
                  : null;
              // A namespace or default import, or `import { default as timers }`.
              if (imported === null || imported === "default") {
                if (specifier.importKind !== "type") moduleBindings.add(specifier.local);
              } else if (specifier.importKind !== "type" && TIMERS.has(imported)) {
                timerBindings.add(specifier.local);
              }
            }
          },
          // `import timers = require("node:timers")` (TypeScript import assignment).
          TSImportEqualsDeclaration(node) {
            if (
              node.importKind !== "type" &&
              node.moduleReference.type === "TSExternalModuleReference" &&
              isTimerModule(node.moduleReference.expression)
            ) {
              moduleBindings.add(node.id);
            }
          },
          VariableDeclarator(node) {
            if (!loadsTimers(node.init)) return;
            if (node.id.type === "Identifier") {
              moduleBindings.add(node.id);
              return;
            }
            if (node.id.type !== "ObjectPattern") return;
            for (const property of node.id.properties) {
              if (
                property.type === "Property" &&
                !property.computed &&
                TIMERS.has(property.key.name ?? property.key.value) &&
                property.value.type === "Identifier"
              ) {
                timerBindings.add(property.value);
              }
            }
          },
          CallExpression(node) {
            const callee = node.callee;
            const member = memberName(callee);
            const hostTimer = [...TIMERS].find((timer) => hostGlobal(callee, timer));
            if (member === "now" && hostGlobal(callee.object, "Date")) {
              found.push({ node, what: "Date.now()" });
            } else if (hostGlobal(callee, "Date")) {
              // `Date()` without `new` returns the current time as a string.
              found.push({ node, what: "Date()" });
            } else if (hostTimer !== undefined) {
              found.push({ node, what: `${hostTimer}()` });
            } else if (callee.type === "Identifier") {
              viaBinding(node, `${callee.name}()`, callee, timerBindings);
            } else if (TIMERS.has(member) && callee.object.type === "Identifier") {
              viaBinding(node, `${callee.object.name}.${member}()`, callee.object, moduleBindings);
            } else if (member === "timeout" && hostGlobal(callee.object, "AbortSignal")) {
              // A host timer that aborts the signal: the TestClock cannot reach it.
              found.push({ node, what: "AbortSignal.timeout()" });
            }
          },
          NewExpression(node) {
            if (hostGlobal(node.callee, "Date") && node.arguments.length === 0) {
              found.push({ node, what: "new Date()" });
            }
          },
          "Program:exit"(program) {
            // The allow entry is an exact count, so it can only go down: a move PR that
            // removes reads must lower its entry, and a new read fails.
            // Bindings are known only now: an import or require can follow the call.
            const reads = found.filter(({ check }) => check === undefined || resolvesTo(check));
            for (const { node, what } of reads.slice(allowed)) {
              context.report({ node, messageId: "raw", data: { what } });
            }
            if (reads.length < allowed) {
              context.report({
                node: program,
                messageId: "lowerAllow",
                data: { found: String(reads.length), allowed: String(allowed) },
              });
            }
          },
        };
      },
    },
    "no-global-clock-patch": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow global fake timers and Date patches in agent-loop tests that moved to the TestClock",
        },
        messages: {
          patch:
            "{{what}} patches time for the whole test process. This test drives loop time with " +
            "makeTestEffectRunner (one TestClock for the runner and the HostClock) instead.",
        },
      },
      create(context) {
        const PATCHES = new Set(["useFakeTimers", "setSystemTime", "advanceTimersByTime"]);
        const calleeName = (callee) =>
          callee.type === "Identifier"
            ? callee.name
            : callee.type === "MemberExpression" &&
                !callee.computed &&
                callee.property.type === "Identifier"
              ? callee.property.name
              : null;
        return {
          CallExpression(node) {
            const name = calleeName(node.callee);
            if (name !== null && PATCHES.has(name)) {
              context.report({ node, messageId: "patch", data: { what: `${name}()` } });
              return;
            }
            const [target, method] = node.arguments;
            if (
              name === "spyOn" &&
              target?.type === "Identifier" &&
              target.name === "Date" &&
              method?.type === "Literal" &&
              method.value === "now"
            ) {
              context.report({ node, messageId: "patch", data: { what: 'spyOn(Date, "now")' } });
            }
          },
          // `Date.now = () => t` (or `globalThis.Date.now = ...`) replaces the clock directly.
          AssignmentExpression(node) {
            const left = node.left;
            // `Date`, `globalThis.Date` or Node's `global.Date`: one process-wide clock.
            if (
              memberName(left) === "now" &&
              isHostGlobal(context.sourceCode, left.object, "Date")
            ) {
              context.report({ node, messageId: "patch", data: { what: "Date.now = ..." } });
            }
          },
        };
      },
    },
    "no-clear-dom-global": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow clearing DOM globals (globalThis.window = undefined) in tests",
        },
        messages: {
          clear:
            "Clearing globalThis.{{name}} leaks into every later test file in the same bun process: tests/ui/dom installs the DOM globals only once per process (#5084). Call saveDomGlobals() from tests/ui/domGlobals in beforeEach, before replacing them, and restoreDomGlobals() in afterEach.",
        },
      },
      create(context) {
        // Must match DOM_GLOBAL_KEYS in tests/ui/domGlobals.ts (scripts/noClearDomGlobal.test.ts
        // checks that every key there is reported).
        const DOM_GLOBALS = new Set([
          "window",
          "document",
          "navigator",
          "localStorage",
          "CustomEvent",
          "DocumentFragment",
          "Element",
          "HTMLInputElement",
          "HTMLElement",
          "NodeFilter",
          "Node",
          "Image",
          "requestAnimationFrame",
          "cancelAnimationFrame",
          "getComputedStyle",
          "ResizeObserver",
          "IntersectionObserver",
          "MutationObserver",
        ]);
        const unwrap = (node) => {
          while (
            node.type === "TSAsExpression" ||
            node.type === "TSTypeAssertion" ||
            node.type === "TSNonNullExpression" ||
            node.type === "TSSatisfiesExpression"
          ) {
            node = node.expression;
          }
          return node;
        };
        // Returns the DOM global name for `globalThis.X` / `(globalThis as T).X` / `global["X"]`.
        const domGlobalName = (member) => {
          if (member.type !== "MemberExpression") {
            return null;
          }
          const object = unwrap(member.object);
          if (object.type !== "Identifier" || !["globalThis", "global"].includes(object.name)) {
            return null;
          }
          const name = member.computed
            ? member.property.type === "Literal"
              ? member.property.value
              : null
            : member.property.name;
          return DOM_GLOBALS.has(name) ? name : null;
        };
        // `delete globalThis.X` is not reported: tests also use it to put back a global that
        // was absent before (`if (original) { restore } else { delete }`), and telling the
        // two apart needs flow analysis.
        const isUndefined = (node) => {
          node = unwrap(node);
          return (
            (node.type === "Identifier" && node.name === "undefined") ||
            (node.type === "UnaryExpression" && node.operator === "void")
          );
        };
        return {
          AssignmentExpression(node) {
            const name = domGlobalName(node.left);
            if (node.operator === "=" && name != null && isUndefined(node.right)) {
              context.report({ node, messageId: "clear", data: { name } });
            }
          },
        };
      },
    },
    "require-module-mock-restore": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require every bun `mock.module` registration in a test to be restored after the suite",
        },
        schema: [
          {
            type: "object",
            properties: {
              // Repo-relative test path -> specifiers whose mock may stay unrestored.
              allow: {
                type: "object",
                additionalProperties: { type: "array", items: { type: "string" } },
              },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          unrestored:
            'mock.module("{{specifier}}") leaks into every later test file in the same bun process (`mock.restore()` does not undo module mocks). Restore it with `restoreModulesAfterSuite([["{{specifier}}", { ...realModule }]])` from tests/ui/moduleMocks, re-register the real exports in `afterAll`/`afterEach`, or inject the dependency instead of mocking the module. Restores that may not run (conditional, in helpers passed as values, in `afterEach` of an all-skipped suite) or come from a mutated list do not count.',
          dynamicSpecifier:
            "mock.module needs a statically known specifier (a string literal, a `const` string, or a loop over a `const` array of them) so its restore can be verified.",
        },
      },
      create(context) {
        // bun registers mock.module process-wide and never unregisters it, so a mock silently
        // replaces the module for every test file that runs later in the same shard, whether it
        // was registered at file scope, from a hook, a test body or a helper. That made
        // unrelated suites fail only for certain CI shard orders (#4524, #3359, #4639).
        //
        // A registration is a restore when it runs only from teardown: inside an
        // `afterAll`/`afterEach` callback, or inside a same-file function whose every use is a
        // call from teardown code (or its registration as the hook callback itself). A helper
        // that setup code also calls is an installer. `restoreModulesAfterSuite` entries are
        // restores too. A restore covers installs in the `describe` block (or file) its hook
        // runs in, including nested blocks; load-time installs run before every test, so any
        // restore that runs covers them. Skipped suites and never-called helpers do not run.
        // This is a flow-insensitive lint heuristic for the repo's idioms, not a proof, so it
        // errs in one direction (#4660): installs over-approximate and restores
        // under-approximate (a restore that may not run, or may not cover a specifier, counts
        // as none).
        const allowed = new Set(
          context.options[0]?.allow?.[
            path.relative(context.cwd, context.filename).split(path.sep).join("/")
          ] ?? []
        );
        const RESTORE_HOOKS = new Set(["afterAll", "afterEach"]);
        const { sourceCode } = context;
        const mockCalls = [];
        const restoreListCalls = [];
        const allCalls = [];
        const exitStatements = [];

        const isFunctionNode = (node) =>
          node?.type === "ArrowFunctionExpression" ||
          node?.type === "FunctionExpression" ||
          node?.type === "FunctionDeclaration";
        const isMockModuleCall = (node) =>
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.object.type === "Identifier" &&
          node.callee.object.name === "mock" &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "module";
        const unwrapTypeAssertions = (node) => {
          let current = node;
          while (current?.type === "TSAsExpression" || current?.type === "TSSatisfiesExpression") {
            current = current.expression;
          }
          return current;
        };
        const findVariable = (identifier) => {
          for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
            const variable = scope.set.get(identifier.name);
            if (variable) {
              return variable;
            }
          }
          return null;
        };
        // Only the real helper registers an afterAll; a local look-alike does not.
        const isRestoreListHelper = (callee) => {
          const def = callee.type === "Identifier" ? findVariable(callee)?.defs[0] : null;
          return (
            callee.name === "restoreModulesAfterSuite" &&
            def?.type === "ImportBinding" &&
            String(def.parent.source.value).endsWith("/moduleMocks")
          );
        };
        // A loop leaves the elements alone when it destructures each one
        // (`for (const [p, real] of entries)`) or never reaches into or hands off its variable
        // except to mock.module; `for (const entry of entries) entry[0] = "b"` rewrites the list.
        const loopKeepsElements = (loop) => {
          const declarator =
            loop.left.type === "VariableDeclaration" ? loop.left.declarations[0] : null;
          if (declarator?.id.type === "ArrayPattern") {
            return declarator.id.elements.every((e) => e == null || e.type === "Identifier");
          }
          return (
            declarator?.id.type === "Identifier" &&
            sourceCode.getDeclaredVariables(declarator)[0].references.every(({ identifier }) => {
              const parent = identifier.parent;
              return parent.type === "CallExpression" || parent.type === "NewExpression"
                ? isMockModuleCall(parent) && parent.arguments[0] === identifier
                : !(parent.type === "MemberExpression" && parent.object === identifier);
            })
          );
        };
        // A `const` array still holds its literal elements only when every use reads it
        // whole: looping over it, spreading it into a copy, or handing it to
        // restoreModulesAfterSuite. Any other use (`entries.length = 0`, `.push`, passing it
        // elsewhere, exporting it) may change what it holds by the time it is read.
        const isSealedArray = (variable) =>
          variable.defs[0].parent.parent?.type !== "ExportNamedDeclaration" &&
          variable.references.every((reference) => {
            if (reference.init) {
              return true;
            }
            let node = reference.identifier;
            while (
              node.parent.type === "TSAsExpression" ||
              node.parent.type === "TSSatisfiesExpression" ||
              node.parent.type === "TSNonNullExpression"
            ) {
              node = node.parent;
            }
            const parent = node.parent;
            return (
              (parent.type === "ForOfStatement" &&
                parent.right === node &&
                loopKeepsElements(parent)) ||
              (parent.type === "SpreadElement" && parent.parent.type === "ArrayExpression") ||
              (parent.type === "CallExpression" &&
                parent.arguments[0] === node &&
                isRestoreListHelper(parent.callee))
            );
          });
        // Element nodes of a statically known array: an array literal (spreads of other known
        // arrays included) or a sealed `const` bound to one.
        const resolveArrayElements = (rawNode, depth = 0) => {
          const node = unwrapTypeAssertions(rawNode);
          if (depth > 5 || node == null) {
            return null;
          }
          if (node.type === "Identifier") {
            const variable = findVariable(node);
            const def = variable?.defs[0];
            return def?.type === "Variable" &&
              def.parent.kind === "const" &&
              isSealedArray(variable)
              ? resolveArrayElements(def.node.init, depth + 1)
              : null;
          }
          if (node.type !== "ArrayExpression") {
            return null;
          }
          const elements = [];
          for (const element of node.elements) {
            if (element?.type === "SpreadElement") {
              const spread = resolveArrayElements(element.argument, depth + 1);
              if (spread == null) {
                return null;
              }
              elements.push(...spread);
            } else if (element != null) {
              elements.push(element);
            }
          }
          return elements;
        };
        // Every specifier string an expression can evaluate to, or null when not static. Covers
        // literals, `const` strings, and loop variables over known arrays (`for (const p of
        // PATHS)`, `for (const [p, exports] of realModules)`), so looped installs and restores
        // stay checkable.
        const resolveSpecifiers = (rawNode, depth = 0) => {
          const node = unwrapTypeAssertions(rawNode);
          if (depth > 5 || node == null) {
            return null;
          }
          if (node.type === "Literal") {
            return typeof node.value === "string" ? [node.value] : null;
          }
          if (node.type === "TemplateLiteral") {
            return node.expressions.length === 0 ? [node.quasis[0].value.cooked] : null;
          }
          if (node.type !== "Identifier") {
            return null;
          }
          const def = findVariable(node)?.defs[0];
          if (def?.type !== "Variable") {
            return null;
          }
          const declarator = def.node;
          const declaration = def.parent;
          if (
            declaration.parent?.type === "ForOfStatement" &&
            declaration.parent.left === declaration
          ) {
            const elements = resolveArrayElements(declaration.parent.right, depth + 1);
            if (elements == null) {
              return null;
            }
            let pick;
            if (declarator.id.type === "Identifier") {
              pick = (element) => element;
            } else if (
              declarator.id.type === "ArrayPattern" &&
              declarator.id.elements[0]?.type === "Identifier" &&
              declarator.id.elements[0].name === node.name
            ) {
              pick = (element) => (element.type === "ArrayExpression" ? element.elements[0] : null);
            } else {
              return null;
            }
            const specifiers = [];
            for (const element of elements) {
              const resolved = resolveSpecifiers(pick(element), depth + 1);
              if (resolved == null) {
                return null;
              }
              specifiers.push(...resolved);
            }
            return specifiers;
          }
          return declaration.kind === "const" && declarator.id.type === "Identifier"
            ? resolveSpecifiers(declarator.init, depth + 1)
            : null;
        };
        const getCalleeRootName = (callee) => {
          let current = callee;
          while (current.type === "MemberExpression" || current.type === "CallExpression") {
            current = current.type === "MemberExpression" ? current.object : current.callee;
          }
          return current.type === "Identifier" ? current.name : null;
        };
        const SUITE_CALLS = new Set(["describe", "xdescribe"]);
        const HOOK_CALLS = new Set(["beforeAll", "beforeEach", "afterAll", "afterEach"]);
        const TEST_CALLS = new Set(["test", "it", "xtest", "xit"]);
        // Whether the callee chain uses one of `names`, e.g. `test.skip.each(rows)(...)`.
        const calleeUses = (call, names) => {
          for (
            let callee = call.callee;
            callee.type === "MemberExpression" || callee.type === "CallExpression";
            callee = callee.type === "MemberExpression" ? callee.object : callee.callee
          ) {
            if (
              callee.type === "MemberExpression" &&
              !callee.computed &&
              callee.property.type === "Identifier" &&
              names.has(callee.property.name)
            ) {
              return true;
            }
          }
          return false;
        };
        const SKIP_MODIFIERS = new Set(["skip", "todo"]);
        const CONDITIONAL_MODIFIERS = new Set(["if", "skipIf", "todoIf"]);
        // `describe.skip(...)`, `test.todo(...)`, `xit(...)`: the callback never runs.
        const isSkippedCall = (call) =>
          getCalleeRootName(call.callee)?.startsWith("x") || calleeUses(call, SKIP_MODIFIERS);
        const isFunctionContext = (node) => isFunctionNode(node) || node.type === "Program";
        const enclosingContext = (node) =>
          sourceCode.getAncestors(node).findLast((ancestor) => isFunctionContext(ancestor));
        // The function a variable names: `function f() {}` or `const f = () => {}`.
        const functionOfVariable = (variable) => {
          const def = variable?.defs[0];
          if (def?.type === "FunctionName") {
            return def.node;
          }
          return def?.type === "Variable" && isFunctionNode(def.node.init) ? def.node.init : null;
        };
        const variableOfFunction = (fn) => {
          const id =
            fn.type === "FunctionDeclaration"
              ? fn.id
              : fn.parent?.type === "VariableDeclarator"
                ? fn.parent.id
                : null;
          return id?.type === "Identifier" ? findVariable(id) : null;
        };
        const suiteIsWithin = (inner, outer) =>
          outer === null ||
          (inner !== null && outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1]);
        const LOOPS = new Set([
          "ForStatement",
          "ForInStatement",
          "ForOfStatement",
          "WhileStatement",
          "DoWhileStatement",
        ]);
        // Whether `node` can be skipped while its enclosing function runs: it sits in a branch
        // (`if (p === "a") mock.module(p, ...)` in a loop), a return/throw precedes it, or a
        // return/throw/break/continue sits in a loop around it.
        const runsConditionally = (node) => {
          const fn = enclosingContext(node);
          const loops = [];
          for (let child = node; child !== fn; child = child.parent) {
            const parent = child.parent;
            if (
              (parent.type === "IfStatement" && parent.test !== child) ||
              (parent.type === "ConditionalExpression" && parent.test !== child) ||
              (parent.type === "LogicalExpression" && parent.right === child) ||
              (parent.type === "SwitchCase" && parent.test !== child) ||
              parent.type === "CatchClause"
            ) {
              return true;
            }
            if (LOOPS.has(parent.type)) {
              loops.push(parent);
            }
          }
          return exitStatements.some(
            (exit) =>
              enclosingContext(exit) === fn &&
              (loops.some((loop) => suiteIsWithin(exit, loop)) ||
                ((exit.type === "ReturnStatement" || exit.type === "ThrowStatement") &&
                  exit.range[0] < node.range[0]))
          );
        };

        // Whether bun surely skips every test of `suite` (a describe callback, or null for the
        // file), so its `afterEach` hooks never run: its body registers at least one test and
        // every test it registers is skip/todo (or `.each([])`), counting inline nested suites.
        // Anything the rule cannot see (other calls that may register tests, describe callbacks
        // passed by name, aliased test functions) means tests may run.
        const isEmptyEach = (call) =>
          (call.callee.type === "MemberExpression" &&
            !call.callee.computed &&
            call.callee.property.name === "each" &&
            call.arguments[0]?.type === "ArrayExpression" &&
            call.arguments[0].elements.length === 0) ||
          (call.callee.type === "CallExpression" && isEmptyEach(call.callee));
        const allTestsSkipped = (suite) => {
          const body = suite ?? sourceCode.ast;
          let sawTest = false;
          for (const call of allCalls) {
            if (enclosingContext(call) !== body) {
              continue;
            }
            const root = getCalleeRootName(call.callee);
            if (TEST_CALLS.has(root)) {
              if (!isSkippedCall(call) && !isEmptyEach(call)) {
                return false;
              }
              sawTest = true;
            } else if (SUITE_CALLS.has(root)) {
              const callback = call.arguments.find((argument) => isFunctionNode(argument));
              if (!isSkippedCall(call) && (callback == null || !allTestsSkipped(callback))) {
                return false;
              }
            } else if (!HOOK_CALLS.has(root) && root !== "mock") {
              return false;
            }
          }
          return sawTest;
        };

        // Where a function (or the Program) runs:
        // - suites: the `describe` callbacks (null = the whole file) whose tests execute it; empty
        //   when it never runs (skipped suites, dead helpers). Hooks registered here join them;
        // - atLoad: it runs while the file evaluates, before any test;
        // - scoped: the suites whose hooks or tests run it (installs there need a restore in
        //   that suite or an enclosing one);
        // - teardown: it runs only from `afterAll`/`afterEach`;
        // - sure: the suites it surely runs in, so restores there count. Conditional call
        //   sites, values passed around, and `afterEach` of an all-skipped suite add none.
        // Named helpers take the union over their call sites, resolved by binding, so a helper
        // that setup code also calls is not teardown and its installs belong to every suite and
        // context that calls it. Restoring once suffices, so any sure site makes it sure.
        const contextInfo = new Map();
        const NEVER = {
          suites: new Set(),
          atLoad: false,
          scoped: new Set(),
          teardown: false,
          sure: new Set(),
        };
        const infoOf = (fn) => {
          const known = contextInfo.get(fn);
          if (known) {
            return known;
          }
          contextInfo.set(fn, NEVER); // cycle guard
          const info = computeInfo(fn);
          contextInfo.set(fn, info);
          return info;
        };
        const sureAt = (node, info) => (runsConditionally(node) ? new Set() : info.sure);
        // `fn` registered as the callback of a describe/hook/test `call`.
        const callbackInfo = (call, fn) => {
          const owner = getCalleeRootName(call.callee);
          const outer = infoOf(enclosingContext(call));
          if (isSkippedCall(call) || outer.suites.size === 0) {
            return NEVER;
          }
          const sure = calleeUses(call, CONDITIONAL_MODIFIERS) ? new Set() : sureAt(call, outer);
          if (SUITE_CALLS.has(owner)) {
            return {
              ...NEVER,
              suites: new Set([fn]),
              atLoad: true,
              sure: new Set(sure.size ? [fn] : []),
            };
          }
          return {
            ...NEVER,
            suites: outer.suites,
            scoped: outer.suites,
            teardown: RESTORE_HOOKS.has(owner),
            sure: new Set(
              [...sure].filter((suite) => owner !== "afterEach" || !allTestsSkipped(suite))
            ),
          };
        };
        const isCallbackOf = (call, node) =>
          call?.type === "CallExpression" &&
          call.arguments.includes(node) &&
          [SUITE_CALLS, HOOK_CALLS, TEST_CALLS].some((calls) =>
            calls.has(getCalleeRootName(call.callee))
          );
        const computeInfo = (fn) => {
          if (fn.type === "Program") {
            return { ...NEVER, suites: new Set([null]), atLoad: true, sure: new Set([null]) };
          }
          if (isCallbackOf(fn.parent, fn)) {
            return callbackInfo(fn.parent, fn);
          }
          const variable = variableOfFunction(fn);
          const reads = variable?.references.filter((reference) => reference.isRead()) ?? [];
          if (reads.length === 0) {
            // Anonymous callbacks and IIFEs run wherever their enclosing code runs; an unused
            // named function never runs.
            if (variable) {
              return NEVER;
            }
            const enclosing = infoOf(enclosingContext(fn));
            return { ...enclosing, sure: sureAt(fn, enclosing) };
          }
          const info = {
            ...NEVER,
            suites: new Set(),
            scoped: new Set(),
            teardown: true,
            sure: new Set(),
          };
          for (const reference of reads) {
            const identifier = reference.identifier;
            const parent = identifier.parent;
            let site;
            if (parent.type === "CallExpression" && parent.callee === identifier) {
              const caller = infoOf(enclosingContext(parent));
              site = { ...caller, sure: sureAt(parent, caller) };
            } else if (isCallbackOf(parent, identifier)) {
              // `beforeEach(install)` / `afterEach(restore)` / `describe("x", suiteBody)`.
              site = callbackInfo(parent, fn);
            } else if (infoOf(enclosingContext(identifier)).suites.size === 0) {
              site = NEVER; // referenced only from code that never runs
            } else {
              // Stored or passed to another API: it may run anywhere, even after a suite's
              // restore, so only a file-scope restore covers its installs.
              site = { ...NEVER, suites: new Set([null]), scoped: new Set([null]) };
            }
            site.suites.forEach((suite) => info.suites.add(suite));
            site.scoped.forEach((suite) => info.scoped.add(suite));
            site.sure.forEach((suite) => info.sure.add(suite));
            info.atLoad ||= site.atLoad;
            info.teardown &&= site.teardown;
          }
          return info;
        };

        return {
          CallExpression(node) {
            allCalls.push(node);
            if (
              node.callee.type === "Identifier" &&
              node.callee.name === "restoreModulesAfterSuite"
            ) {
              if (isRestoreListHelper(node.callee)) {
                restoreListCalls.push(node);
              }
              return;
            }
            if (isMockModuleCall(node)) {
              mockCalls.push(node);
            }
          },
          "ReturnStatement, ThrowStatement, BreakStatement, ContinueStatement"(node) {
            exitStatements.push(node);
          },
          "Program:exit"() {
            const restores = [];
            for (const node of restoreListCalls) {
              const specifiers = new Set();
              for (const entry of resolveArrayElements(node.arguments[0]) ?? []) {
                if (entry.type === "ArrayExpression") {
                  (resolveSpecifiers(entry.elements[0]) ?? []).forEach((s) => specifiers.add(s));
                }
              }
              // It registers an `afterAll` in each suite its call surely runs in.
              restores.push({ specifiers, suites: sureAt(node, infoOf(enclosingContext(node))) });
            }
            const installs = [];
            for (const node of mockCalls) {
              const info = infoOf(enclosingContext(node));
              const specifiers = resolveSpecifiers(node.arguments[0]);
              if (info.teardown) {
                restores.push({
                  specifiers: new Set(specifiers ?? []),
                  suites: sureAt(node, info),
                });
              } else if (info.suites.size === 0) {
                // Never runs (skipped suite, uncalled helper): nothing to restore or resolve.
              } else if (specifiers == null) {
                context.report({ node, messageId: "dynamicSpecifier" });
              } else {
                installs.push({ node, specifiers, info });
              }
            }
            for (const { node, specifiers, info } of installs) {
              for (const specifier of specifiers) {
                const matching = restores.filter(
                  (restore) => restore.specifiers.has(specifier) && restore.suites.size > 0
                );
                // A load-time install precedes every test, so any restore that runs covers it.
                // Each suite whose hooks or tests install needs a restore in it or an enclosing
                // suite. A helper called from both contexts must satisfy both.
                const covered =
                  (!info.atLoad || matching.length > 0) &&
                  [...info.scoped].every((suite) =>
                    matching.some((restore) =>
                      [...restore.suites].some((outer) => suiteIsWithin(suite, outer))
                    )
                  );
                if (!covered && !allowed.has(specifier)) {
                  context.report({ node, messageId: "unrestored", data: { specifier } });
                }
              }
            }
          },
        };
      },
    },
    "no-direct-web-storage": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow direct localStorage/sessionStorage access outside the persisted-state helpers",
        },
        messages: {
          direct:
            "Do not access {{name}} directly. Use the persisted-state helpers in src/browser/hooks/usePersistedState.ts: every write must go through the shared write path, which evicts caches on quota errors and enforces the key registry.",
        },
      },
      create(context) {
        // localStorage is one ~5 MB origin quota shared by every feature. Direct access bypassed
        // the key registry and filled the quota (drafts stopped persisting), so all access goes
        // through usePersistedState.ts. A local variable or parameter named `storage` is fine.
        const STORAGE_GLOBALS = new Set(["localStorage", "sessionStorage"]);
        const GLOBAL_OBJECTS = new Set(["window", "globalThis", "self"]);
        const report = (node, name) =>
          context.report({ node, messageId: "direct", data: { name } });
        const memberName = (node) => {
          if (!node.computed && node.property.type === "Identifier") return node.property.name;
          if (node.computed && node.property.type === "Literal") return node.property.value;
          return null;
        };
        // `const { localStorage } = window` reads the property without a MemberExpression, and the
        // new binding has a declaration, so the reference check below would not see it.
        // `window as Window`, `window!` and `window satisfies ...` still name the global object.
        const checkDestructuring = (pattern, rawSource) => {
          const source = rawSource ? unwrapAssertions(rawSource) : rawSource;
          if (pattern.type !== "ObjectPattern" || source?.type !== "Identifier") return;
          if (!GLOBAL_OBJECTS.has(source.name)) return;
          for (const property of pattern.properties) {
            if (property.type !== "Property") continue;
            const name =
              !property.computed && property.key.type === "Identifier"
                ? property.key.name
                : property.key.type === "Literal"
                  ? property.key.value
                  : null;
            if (STORAGE_GLOBALS.has(name)) report(property, `${source.name}.${name}`);
          }
        };
        return {
          MemberExpression(node) {
            const name = memberName(node);
            const object = unwrapAssertions(node.object);
            if (
              STORAGE_GLOBALS.has(name) &&
              object.type === "Identifier" &&
              GLOBAL_OBJECTS.has(object.name)
            ) {
              report(node, `${object.name}.${name}`);
            }
          },
          VariableDeclarator(node) {
            checkDestructuring(node.id, node.init);
          },
          AssignmentExpression(node) {
            checkDestructuring(node.left, node.right);
          },
          "Program:exit"(program) {
            const globalScope = context.sourceCode.getScope(program);
            // Bare references resolve to no declaration (or to an implicit/configured global).
            const references = [...globalScope.through];
            for (const variable of globalScope.variables) {
              if (STORAGE_GLOBALS.has(variable.name) && variable.defs.length === 0) {
                references.push(...variable.references);
              }
            }
            for (const reference of references) {
              if (STORAGE_GLOBALS.has(reference.identifier.name)) {
                report(reference.identifier, reference.identifier.name);
              }
            }
          },
        };
      },
    },
    "no-css-zoom": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow the CSS zoom property in renderer code",
        },
        messages: {
          zoom: "Do not use `zoom` here. CSS zoom changes layout differently in Safari than in Chromium (iPhone Safari painted a diagram far outside its frame). Size the element with explicit pixels computed in code, as src/browser/features/Messages/mermaidDiagramBox.ts does. If this `zoom` is not a CSS property, rename it.",
        },
      },
      create(context) {
        // Any object key named zoom is reported, not only keys the rule can prove are styles: a
        // style object can reach a component through a prop, a helper or a spread, and the
        // rule cannot see those types. Rename a field that is not CSS.
        const isZoom = (node, computed) =>
          (node.type === "Identifier" && node.name === "zoom" && !computed) ||
          (node.type === "Literal" && node.value === "zoom") ||
          (node.type === "TemplateLiteral" &&
            node.expressions.length === 0 &&
            node.quasis[0].value.cooked === "zoom");
        const isNamed = (node, name) =>
          (node.type === "Identifier" && node.name === name) ||
          (node.type === "Literal" && node.value === name);
        // CSS names are case-insensitive and may carry a vendor prefix (-webkit-zoom).
        const ZOOM_NAME = /^\s*(?:-[a-z]+-)?zoom\s*$/i;
        // `width:1px;zoom:2` in a cssText or style attribute string.
        const ZOOM_DECLARATION = /(?:^|[;{\s])(?:-[a-z]+-)?zoom\s*:/i;
        // A Tailwind arbitrary property class such as `[zoom:2]` or `md:[zoom:2]`.
        const ZOOM_UTILITY = /(?:^|[^\w-])\[(?:-[a-z]+-)?zoom:/i;
        // The text of a string, a template literal without its expressions, or a concatenation.
        const staticText = (node) => {
          switch (node.type) {
            case "Literal":
              return typeof node.value === "string" ? node.value : "";
            case "TemplateLiteral":
              return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("");
            case "BinaryExpression":
              return node.operator === "+" ? staticText(node.left) + staticText(node.right) : "";
            case "ConditionalExpression":
              return staticText(node.consequent) + ";" + staticText(node.alternate);
            default:
              return "";
          }
        };
        const report = (node) => context.report({ node, messageId: "zoom" });
        return {
          Property(node) {
            if (node.parent.type === "ObjectExpression" && isZoom(node.key, node.computed)) {
              report(node.key);
            }
          },
          MemberExpression(node) {
            const owner = node.object;
            if (
              isZoom(node.property, node.computed) &&
              owner.type === "MemberExpression" &&
              isNamed(owner.property, "style")
            ) {
              report(node.property);
            }
          },
          CallExpression(node) {
            const callee = node.callee;
            if (callee.type !== "MemberExpression" || node.arguments.length === 0) return;
            const [first, second] = node.arguments;
            // element.style.setProperty("zoom", "2"), "ZOOM" and a template literal
            if (isNamed(callee.property, "setProperty") && ZOOM_NAME.test(staticText(first))) {
              report(first);
            }
            // element.setAttribute("style", "zoom:2")
            if (
              isNamed(callee.property, "setAttribute") &&
              staticText(first).trim().toLowerCase() === "style" &&
              second &&
              ZOOM_DECLARATION.test(staticText(second))
            ) {
              report(second);
            }
          },
          // element.style.cssText = "zoom: 2"
          AssignmentExpression(node) {
            if (
              node.left.type === "MemberExpression" &&
              isNamed(node.left.property, "cssText") &&
              ZOOM_DECLARATION.test(staticText(node.right))
            ) {
              report(node.right);
            }
          },
          // className="[zoom:2]", cn("p-2", "[zoom:2]") and `p-2 [zoom:2]`
          Literal(node) {
            if (typeof node.value === "string" && ZOOM_UTILITY.test(node.value)) report(node);
          },
          TemplateElement(node) {
            if (ZOOM_UTILITY.test(node.value.cooked ?? "")) report(node);
          },
        };
      },
    },
    "no-native-interactive-tooltips": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow native title tooltips on interactive controls when the content is long or dynamic",
        },
        messages: {
          useTooltip:
            "Native title tooltips on raw interactive elements truncate easily when the content is long or dynamic. Use the shared Tooltip surface instead, or pass `title` through a shared control that intercepts it.",
        },
      },
      create(context) {
        const MAX_NATIVE_TOOLTIP_LENGTH = 20;
        const INTERACTIVE_TAGS = new Set(["button", "input", "select", "textarea"]);

        const getAttribute = (node, attributeName) =>
          node.attributes.find(
            (attribute) =>
              attribute.type === "JSXAttribute" &&
              attribute.name.type === "JSXIdentifier" &&
              attribute.name.name === attributeName
          ) ?? null;

        const getStaticString = (expression) => {
          if (!expression) {
            return null;
          }

          if (expression.type === "Literal") {
            return typeof expression.value === "string" ? expression.value : null;
          }

          if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) {
            return expression.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join("");
          }

          return null;
        };

        const isProblematicTitleExpression = (expression) => {
          if (!expression) {
            return false;
          }

          if (expression.type === "Literal") {
            if (expression.value == null) {
              return false;
            }

            return (
              typeof expression.value === "string" &&
              (expression.value.includes("\n") ||
                expression.value.length > MAX_NATIVE_TOOLTIP_LENGTH)
            );
          }

          if (expression.type === "TemplateLiteral") {
            if (expression.expressions.length > 0) {
              return true;
            }

            const value = getStaticString(expression);
            return value !== null
              ? value.includes("\n") || value.length > MAX_NATIVE_TOOLTIP_LENGTH
              : true;
          }

          if (expression.type === "ConditionalExpression") {
            return (
              isProblematicTitleExpression(expression.consequent) ||
              isProblematicTitleExpression(expression.alternate)
            );
          }

          const staticValue = getStaticString(expression);
          if (staticValue !== null) {
            return staticValue.includes("\n") || staticValue.length > MAX_NATIVE_TOOLTIP_LENGTH;
          }

          return true;
        };

        return {
          JSXOpeningElement(node) {
            if (node.name.type !== "JSXIdentifier") {
              return;
            }

            const elementName = node.name.name;
            if (elementName !== elementName.toLowerCase()) {
              return;
            }

            const onClickAttribute = getAttribute(node, "onClick");
            const hrefAttribute = getAttribute(node, "href");
            const roleAttribute = getAttribute(node, "role");
            const roleValue =
              roleAttribute &&
              roleAttribute.value?.type === "Literal" &&
              typeof roleAttribute.value.value === "string"
                ? roleAttribute.value.value
                : null;
            const isInteractive =
              INTERACTIVE_TAGS.has(elementName) ||
              (elementName === "a" && hrefAttribute !== null) ||
              onClickAttribute !== null ||
              roleValue === "button" ||
              roleValue === "link" ||
              roleValue === "switch";
            if (!isInteractive) {
              return;
            }

            const titleAttribute = getAttribute(node, "title");
            if (!titleAttribute || !titleAttribute.value) {
              return;
            }

            // Normalize: Literal value nodes and JSXExpressionContainer inner
            // expressions are both valid AST expression nodes that
            // isProblematicTitleExpression already handles.
            let expression;
            if (titleAttribute.value.type === "Literal") {
              expression = titleAttribute.value;
            } else if (titleAttribute.value.type === "JSXExpressionContainer") {
              expression = titleAttribute.value.expression;
            } else {
              return;
            }

            if (isProblematicTitleExpression(expression)) {
              context.report({
                node: titleAttribute,
                messageId: "useTooltip",
              });
            }
          },
        };
      },
    },
    // A fixed real-time wait in a browser test (`await new Promise((r) => setTimeout(r, 50))`,
    // `await sleep(50)`) is slow, and a check after it is racy: "nothing happened" also passes
    // when the unwanted call only comes after the wait. Wait on a signal instead (waitFor, a
    // deferred the fake resolves, settle() in connection.testHarness), or drive time with fake
    // timers (src/browser/testFakeClock.ts). A literal delay under 20 ms is a macrotask yield and
    // passes; any other delay (a constant, `DELAY_MS + 50`) counts as a fixed wait.
    //
    // The rule sees `setTimeout(resolve, delay)` inside a Promise executor and `Bun.sleep(delay)`.
    // Each wait inside a same-file helper (a function declaration or a const, also through an
    // `act()` callback) counts once per call of the helper. When the helper passes one of its
    // parameters as the delay, the argument (or the parameter's default) decides. A wait with an
    // `eslint-disable-next-line` or `eslint-disable-line` comment for this rule does not use up
    // the file's allow count, wherever it sits. Limits: it does not follow imported helpers, a
    // helper that only another helper calls (that call counts once), block disable comments, or
    // other timer APIs.
    "no-fixed-sleep": {
      meta: {
        type: "problem",
        docs: { description: "Disallow fixed real-time waits of 20 ms or more in browser tests" },
        schema: [
          {
            type: "object",
            properties: {
              // Repo-relative file -> the exact number of fixed waits it still has.
              allow: { type: "object", additionalProperties: { type: "integer", minimum: 1 } },
            },
            additionalProperties: false,
          },
        ],
        messages: {
          sleep:
            "This waits a fixed {{delay}} of real time. Wait on a signal (waitFor, a deferred, " +
            "settle()) or drive time with fake timers (src/browser/testFakeClock.ts).",
          lowerAllow:
            "This file has {{found}} fixed waits, but its local/no-fixed-sleep allow entry says " +
            "{{allowed}}. Lower the entry, or remove it at 0.",
        },
      },
      create(context) {
        const MIN_MS = 20;
        const sourceCode = context.sourceCode;
        const relFile = path.relative(context.cwd, context.filename).split(path.sep).join("/");
        const allowed = context.options[0]?.allow?.[relFile] ?? 0;
        const found = [];
        // Helper function -> the waits each call runs: `{ paramIndex }` (the call's argument
        // decides) or `{ delay }` (every call waits that long).
        const helpers = new Map();
        // The delay as shown in the message, or null for a yield: no delay, or a literal under
        // MIN_MS. Any other expression is a fixed wait as far as the rule can tell.
        const fixedDelay = (node) => {
          if (node == null) return null;
          if (node.type === "Literal" && typeof node.value === "number") {
            return node.value >= MIN_MS ? `${node.value} ms` : null;
          }
          return `\`${sourceCode.getText(node)}\` ms`;
        };
        const isFunction = (node) =>
          node?.type === "ArrowFunctionExpression" ||
          node?.type === "FunctionExpression" ||
          node?.type === "FunctionDeclaration";
        const enclosingFunction = (node) => {
          let current = node.parent;
          while (current && !isFunction(current)) current = current.parent;
          return current ?? null;
        };
        // `resolve` itself, `() => resolve()`, or a block that calls `resolve()` among other
        // statements (`() => { cleanup(); resolve(); }`).
        const callsResolve = (callback, resolveName) => {
          if (callback?.type === "Identifier") return callback.name === resolveName;
          if (!isFunction(callback)) return false;
          const isResolveCall = (node) =>
            node?.type === "CallExpression" &&
            node.callee.type === "Identifier" &&
            node.callee.name === resolveName;
          return callback.body.type === "BlockStatement"
            ? callback.body.body.some(
                (statement) =>
                  statement.type === "ExpressionStatement" && isResolveCall(statement.expression)
              )
            : isResolveCall(callback.body);
        };
        // The executor of `new Promise(executor)` that `node` (a setTimeout call) runs in.
        const promiseExecutor = (node) => {
          const executor = enclosingFunction(node);
          return executor?.parent?.type === "NewExpression" &&
            executor.parent.arguments[0] === executor &&
            isHostGlobal(sourceCode, executor.parent.callee, "Promise") &&
            executor.params[0]?.type === "Identifier"
            ? executor
            : null;
        };
        // The declaration that names a function: `function sleep() {}` or `const sleep = ...`.
        const namingDeclaration = (fn) =>
          fn?.type === "FunctionDeclaration" && fn.id
            ? fn
            : fn?.parent?.type === "VariableDeclarator" &&
                fn.parent.init === fn &&
                fn.parent.id.type === "Identifier"
              ? fn.parent
              : null;
        // The named helper whose calls run the wait at `node`: the function around it, or the
        // function around the `act()` call whose callback holds it. Null for a wait written in
        // a test body.
        const helperOf = (node) => {
          let fn = enclosingFunction(node);
          const call = fn?.parent;
          if (
            call?.type === "CallExpression" &&
            call.arguments.includes(fn) &&
            (call.callee.type === "Identifier" ? call.callee.name : memberName(call.callee)) ===
              "act"
          ) {
            fn = enclosingFunction(call);
          }
          return namingDeclaration(fn) ? fn : null;
        };
        const paramName = (param) =>
          param.type === "AssignmentPattern" ? param.left.name : param.name;
        // The statement a node starts in (`await new Promise(...)` over several lines).
        const statementOf = (node) => {
          let current = node;
          while (current.parent && !/Statement$|Declaration$/.test(current.type)) {
            current = current.parent;
          }
          return current;
        };
        // `places`: the nodes a disable comment can sit on for this wait (the timer, the first
        // line of its statement and, for a helper call, the wait inside the helper).
        const report = (node, delay, places = []) =>
          found.push({ node, delay, places: [node, statementOf(node), ...places] });
        // A wait at `anchor` (the Promise of a timer wait, or the Bun.sleep call) with
        // `delayNode`: a helper's waits count at its calls, any other at `reportNode`.
        const recordWait = (anchor, delayNode, reportNode) => {
          const helper = helperOf(anchor);
          const paramIndex =
            delayNode?.type === "Identifier"
              ? (helper?.params.findIndex((param) => paramName(param) === delayNode.name) ?? -1)
              : -1;
          const delay = paramIndex >= 0 ? null : fixedDelay(delayNode);
          if (paramIndex < 0 && delay === null) return;
          if (!helper) {
            report(reportNode, delay, [statementOf(anchor)]);
            return;
          }
          if (!helpers.has(helper)) helpers.set(helper, []);
          const places = [reportNode, statementOf(anchor)];
          helpers.get(helper).push(paramIndex >= 0 ? { paramIndex, places } : { delay, places });
        };
        // Lines whose waits carry a reasoned disable comment for this rule.
        const disabledLines = new Set();
        for (const comment of sourceCode.getAllComments()) {
          const match = /^\s*eslint-disable-(next-)?line\s+([^]*?)(?:\s--[^]*)?$/.exec(
            comment.value
          );
          if (
            !match ||
            !match[2].split(",").some((rule) => rule.trim() === "local/no-fixed-sleep")
          ) {
            continue;
          }
          disabledLines.add(match[1] ? comment.loc.end.line + 1 : comment.loc.start.line);
        }
        return {
          CallExpression(node) {
            const callee = node.callee;
            if (memberName(callee) === "sleep" && isHostGlobal(sourceCode, callee.object, "Bun")) {
              recordWait(node, node.arguments[0], node);
              return;
            }
            const isTimer =
              isHostGlobal(sourceCode, callee, "setTimeout") ||
              (memberName(callee) === "setTimeout" &&
                isHostGlobal(sourceCode, callee.object, "window"));
            if (!isTimer) return;
            const executor = promiseExecutor(node);
            if (executor === null || !callsResolve(node.arguments[0], executor.params[0].name)) {
              return;
            }
            recordWait(executor.parent, node.arguments[1], node);
          },
          "Program:exit"(program) {
            for (const [helper, waits] of helpers) {
              const declaration = namingDeclaration(helper);
              const variable = sourceCode
                .getDeclaredVariables(declaration)
                .find((candidate) => candidate.name === declaration.id.name);
              const calls = (variable?.references ?? [])
                .map((reference) => reference.identifier)
                .filter((id) => id.parent?.type === "CallExpression" && id.parent.callee === id)
                .map((id) => id.parent);
              // A helper that nothing in the file calls (an exported function, one passed by
              // reference) still waits when it runs: count each fixed wait in it once.
              if (calls.length === 0) {
                for (const wait of waits) {
                  if (wait.delay != null) report(wait.places[0], wait.delay, wait.places);
                }
              }
              for (const call of calls) {
                for (const wait of waits) {
                  let delay = wait.delay;
                  if (wait.paramIndex !== undefined) {
                    const param = helper.params[wait.paramIndex];
                    delay = fixedDelay(
                      call.arguments[wait.paramIndex] ??
                        (param.type === "AssignmentPattern" ? param.right : null)
                    );
                  }
                  if (delay != null) report(call, delay, wait.places);
                }
              }
            }
            // A disabled wait is still reported, on its disabled line, so ESLint drops it and its
            // directive counts as used. It does not use up the allow entry.
            const disabledPlace = (wait) =>
              wait.places.find((place) => disabledLines.has(place.loc.start.line));
            const disabled = found
              .filter((wait) => disabledPlace(wait))
              .map((wait) => ({ ...wait, node: disabledPlace(wait) }));
            const counted = found.filter((wait) => !disabledPlace(wait));
            // The allow entry is an exact count, so it can only go down (as in no-raw-clock).
            counted.sort((a, b) => a.node.range[0] - b.node.range[0]);
            for (const { node, delay } of [...disabled, ...counted.slice(allowed)]) {
              context.report({ node, messageId: "sleep", data: { delay } });
            }
            if (counted.length < allowed) {
              context.report({
                node: program,
                messageId: "lowerAllow",
                data: { found: String(counted.length), allowed: String(allowed) },
              });
            }
          },
        };
      },
    },
    // Casting an API double to APIClient in tests hides typos and wrong return types: the
    // `as unknown as APIClient` detour accepts anything, and a single `as APIClient` still
    // accepts any comparable subset. createTestApiClient (src/browser/testUtils.ts)
    // type-checks the partial double instead.
    //
    // The same bypass works through every other spelling of the client type, so the rule
    // also matches the overrides type itself (`as unknown as TestApiOverrides<APIClient>`
    // hands an unchecked fake to createTestApiClient), structural aliases
    // (`NonNullable<ReturnType<typeof useAPI>["api"]>`, `RouterClient<AppRouter>`,
    // `ReturnType<typeof createClient>`), parts of the client (`APIClient["workspace"]`) and
    // transparent wrappers (`Partial<APIClient>`).
    "no-cast-to-api-client": {
      meta: {
        type: "problem",
        docs: { description: "Disallow casting to APIClient (`as APIClient`) in tests" },
        messages: {
          cast: "Use createTestApiClient() from @/browser/testUtils instead of casting to APIClient (or TestApiOverrides, or another spelling of the client type): it type-checks the double against the real procedure types. Annotate the double, or use `satisfies TestApiOverrides<APIClient>`.",
        },
      },
      create(context) {
        const WRAPPERS = new Set(["NonNullable", "Readonly", "Partial", "Required"]);
        // The first definition of the binding a type name refers to, or null for a global.
        const definitionOf = (identifier) => {
          for (let scope = context.sourceCode.getScope(identifier); scope; scope = scope.upper) {
            const variable = scope.set.get(identifier.name);
            if (variable) {
              return variable.defs[0] ?? null;
            }
          }
          return null;
        };
        // The module that exports each name the rule follows, from the repo root.
        const MODULE_OF = {
          APIClient: "src/browser/contexts/API",
          TestApiOverrides: "src/browser/testUtils",
          createClient: "src/common/orpc/client",
          AppRouter: "src/node/orpc/router",
          useAPI: "src/browser/contexts/API",
        };
        // Whether an import declaration loads the module that exports `name`: through the `@/`
        // alias or a relative path. Another module's `createClient` (a database or HTTP client)
        // only shares the name.
        const importsModuleOf = (declaration, name) => {
          const source = declaration.source.value;
          const resolved = source.startsWith("@/")
            ? `src/${source.slice(2)}`
            : source.startsWith(".")
              ? path.resolve(path.dirname(context.filename), source)
              : source;
          const normalized = resolved
            .split(path.sep)
            .join("/")
            .replace(/\.tsx?$/, "");
          return normalized === MODULE_OF[name] || normalized.endsWith(`/${MODULE_OF[name]}`);
        };
        // The exported name behind a type identifier: the imported name of an aliased import
        // (`import type { APIClient as Client }`), else the identifier's own name. Null for an
        // import of a name the rule follows from another module (an SDK's own `APIClient`).
        const importedName = (identifier) => {
          const def = definitionOf(identifier);
          if (def?.type !== "ImportBinding" || def.node.type !== "ImportSpecifier") {
            return identifier.name;
          }
          const name = def.node.imported.name ?? def.node.imported.value;
          return !Object.hasOwn(MODULE_OF, name) || importsModuleOf(def.parent, name) ? name : null;
        };
        // Whether `identifier` is a namespace import of the module that exports `name`.
        const isNamespaceImportOf = (identifier, name) => {
          const def = definitionOf(identifier);
          return (
            def?.type === "ImportBinding" &&
            def.node.type === "ImportNamespaceSpecifier" &&
            importsModuleOf(def.parent, name)
          );
        };
        // Whether `identifier` is bound to an import of `name` from its module, aliased or not.
        // A local helper that only shares the name (`function createClient()` in a router test)
        // is not the API client's factory.
        const isImportOf = (identifier, name) => {
          const def = definitionOf(identifier);
          return (
            def?.type === "ImportBinding" &&
            def.node.type === "ImportSpecifier" &&
            (def.node.imported.name ?? def.node.imported.value) === name &&
            importsModuleOf(def.parent, name)
          );
        };
        // `typeof useAPI` (an import of it) or `typeof APIModule.useAPI` (through a namespace
        // import).
        const isTypeofImport = (type, name) => {
          if (type?.type !== "TSTypeQuery") {
            return false;
          }
          const expression = type.exprName;
          if (expression.type === "Identifier") {
            return isImportOf(expression, name);
          }
          if (
            expression.type !== "TSQualifiedName" ||
            expression.left.type !== "Identifier" ||
            expression.right.name !== name
          ) {
            return false;
          }
          return isNamespaceImportOf(expression.left, name);
        };
        // Whether a type spells APIClient, a part of it, or its test overrides type.
        const isApiClientType = (type, depth = 0) => {
          if (type == null || depth > 8) {
            return false;
          }
          if (type.type === "TSIndexedAccessType") {
            const object = type.objectType;
            // `ReturnType<typeof useAPI>["api"]` (the client the API context hands out).
            if (
              typeReferenceName(object) === "ReturnType" &&
              type.indexType.type === "TSLiteralType" &&
              type.indexType.literal.value === "api" &&
              isTypeofImport(typeArgumentsOf(object)[0], "useAPI")
            ) {
              return true;
            }
            // `APIClient["workspace"]`, `APIClient["workspace"]["getInfo"]`.
            return isApiClientType(object, depth + 1);
          }
          if (type.type !== "TSTypeReference") {
            return false;
          }
          const [firstArgument] = typeArgumentsOf(type);
          // `APIModule.APIClient` through a namespace import of the API context module.
          if (type.typeName.type === "TSQualifiedName") {
            const { left, right } = type.typeName;
            return (
              right.name === "APIClient" &&
              left.type === "Identifier" &&
              isNamespaceImportOf(left, "APIClient")
            );
          }
          if (type.typeName.type !== "Identifier") {
            return false;
          }
          const name = importedName(type.typeName);
          if (name === "APIClient" || name === "TestApiOverrides") {
            return true;
          }
          if (WRAPPERS.has(name)) {
            return isApiClientType(firstArgument, depth + 1);
          }
          if (name === "RouterClient") {
            return (
              firstArgument?.type === "TSTypeReference" &&
              firstArgument.typeName.type === "Identifier" &&
              isImportOf(firstArgument.typeName, "AppRouter")
            );
          }
          if (name === "ReturnType") {
            // APIClient is declared as `ReturnType<typeof createClient>`.
            return isTypeofImport(firstArgument, "createClient");
          }
          // A local alias: `type Client = APIClient`, `type Api = NonNullable<...>`.
          const def = definitionOf(type.typeName);
          return def?.type === "Type" && isApiClientType(def.node.typeAnnotation, depth + 1);
        };
        return {
          // Matches `x as APIClient` and the outer assertion of `x as unknown as APIClient`
          // (one report per chain, since the inner `as unknown` does not target APIClient).
          TSAsExpression(node) {
            if (isApiClientType(node.typeAnnotation)) {
              context.report({ node, messageId: "cast" });
            }
          },
        };
      },
    },
    // Ported from anti-slop (https://github.com/dmmulroy/anti-slop).
    // Chained assertions like `x as unknown as T` fabricate type evidence:
    // the detour through `unknown` bypasses TypeScript's assertion overlap
    // check, so any value can be relabeled as any type. Fix the source type,
    // or validate untrusted input at the boundary (type guard / zod) instead.
    // Chains made only of `as const` are allowed.
    "no-chained-type-assertions": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow chained type assertions (e.g. `x as unknown as T`)",
        },
        messages: {
          chained:
            "Chained type assertions discard type evidence. Keep the original precise type, fix the source type, or parse/validate untrusted input at its boundary before narrowing.",
        },
      },
      create(context) {
        const isAssertion = (node) =>
          node.type === "TSAsExpression" || node.type === "TSTypeAssertion";
        const isConstAssertion = (node) =>
          node.typeAnnotation.type === "TSTypeReference" &&
          node.typeAnnotation.typeName.type === "Identifier" &&
          node.typeAnnotation.typeName.name === "const";
        // Non-null and satisfies wrappers are transparent links in a chain:
        // `(x as unknown)! as T` fabricates evidence exactly like
        // `x as unknown as T`, so traverse them in both walk directions.
        const isPassthrough = (node) =>
          node.type === "TSNonNullExpression" || node.type === "TSSatisfiesExpression";
        const unwrapPassthrough = (node) => {
          let current = node;
          while (isPassthrough(current)) {
            current = current.expression;
          }
          return current;
        };
        const check = (node) => {
          // Report once, from the outermost assertion of a chain.
          let child = node;
          let parent = node.parent;
          while (isPassthrough(parent) && parent.expression === child) {
            child = parent;
            parent = parent.parent;
          }
          if (isAssertion(parent) && parent.expression === child) {
            return;
          }
          let assertionCount = 0;
          let hasNonConstAssertion = false;
          let current = node;
          while (isAssertion(current)) {
            assertionCount += 1;
            hasNonConstAssertion ||= !isConstAssertion(current);
            current = unwrapPassthrough(current.expression);
          }
          if (assertionCount > 1 && hasNonConstAssertion) {
            context.report({ node, messageId: "chained" });
          }
        };
        return {
          TSAsExpression: check,
          TSTypeAssertion: check,
        };
      },
    },
    // Ported from anti-slop (https://github.com/dmmulroy/anti-slop).
    // `...(cond ? { x } : {})` hides property omission behind an empty-object
    // spread; the compiler sees `x` as merely optional instead of knowing when
    // it is present. Only fires inside object literals (JSX spread attributes
    // are exempt).
    "no-conditional-empty-object-spread": {
      meta: {
        type: "suggestion",
        docs: {
          description:
            "Disallow object spreads that conditionally spread an empty object to omit fields",
        },
        messages: {
          avoid:
            "Conditional empty-object spread hides property omission. Build the object in separate statements and add the property only when present.",
        },
      },
      create(context) {
        const isEmptyObjectExpression = (node) =>
          node.type === "ObjectExpression" && node.properties.length === 0;
        return {
          SpreadElement(node) {
            if (node.parent.type !== "ObjectExpression") {
              return;
            }
            const argument = node.argument;
            if (
              argument.type === "ConditionalExpression" &&
              (isEmptyObjectExpression(argument.consequent) ||
                isEmptyObjectExpression(argument.alternate))
            ) {
              context.report({ node, messageId: "avoid" });
            }
          },
        };
      },
    },
    // Ported from anti-slop (https://github.com/dmmulroy/anti-slop).
    // When a value's type is syntactically known (a literal, or a stable const
    // tracing back to one), annotating or asserting it as `unknown`, `object`,
    // or `Record<...>` throws away evidence the compiler already had. Keep
    // inference, validate with `satisfies`, or use a named owner type.
    // Empty object literals flowing into dictionary types are exempt
    // (accumulator pattern: `const acc: Record<string, X> = {}`).
    "no-known-value-widening": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow explicitly widening syntactically known values to broad types that discard type evidence",
        },
        messages: {
          widening:
            "The explicit {{target}} type on {{subject}} discards known type evidence. Keep inference, validate with `satisfies`, or use a named owner type.",
        },
        schema: [
          {
            type: "object",
            properties: {
              // When false, only assertion-position widening (`x as unknown`,
              // `{...} as Record<string, unknown>`) is checked; annotation
              // flows (bindings, returns, class properties) are left alone.
              checkAnnotations: { type: "boolean" },
            },
            additionalProperties: false,
          },
        ],
      },
      create(context) {
        const sourceCode = context.sourceCode;
        const checkAnnotations = context.options[0]?.checkAnnotations ?? true;

        const reportFlow = (expression, targetKind, subject) => {
          if (targetKind === null) {
            return;
          }
          if (targetKind === "open dictionary" && isEmptyObjectExpression(expression)) {
            return;
          }
          if (!hasKnownEvidence(sourceCode, expression)) {
            return;
          }
          context.report({
            node: expression,
            messageId: "widening",
            data: { target: targetKind, subject },
          });
        };

        const annotationTarget = (annotation) =>
          annotation == null || !checkAnnotations
            ? null
            : classifyWideningTarget(annotation.typeAnnotation);

        const checkAssertion = (node) => {
          // Skip inner assertions of chains; no-chained-type-assertions owns those.
          if (node.parent.type === "TSAsExpression" || node.parent.type === "TSTypeAssertion") {
            return;
          }
          reportFlow(node.expression, classifyWideningTarget(node.typeAnnotation), "assertion");
        };

        return {
          VariableDeclarator(node) {
            if (node.init === null || node.id.type !== "Identifier") {
              return;
            }
            reportFlow(
              node.init,
              annotationTarget(node.id.typeAnnotation),
              `binding \`${node.id.name}\``
            );
          },
          PropertyDefinition(node) {
            if (node.value === null) {
              return;
            }
            reportFlow(node.value, annotationTarget(node.typeAnnotation), "class property");
          },
          AssignmentExpression(node) {
            if (node.operator !== "=" || node.left.type !== "Identifier") {
              return;
            }
            const variable = resolveVariable(sourceCode, node.left);
            if (variable === null) {
              return;
            }
            const declarator = variableDeclarator(variable);
            if (declarator === null || declarator.id.type !== "Identifier") {
              return;
            }
            reportFlow(
              node.right,
              annotationTarget(declarator.id.typeAnnotation),
              `binding \`${declarator.id.name}\``
            );
          },
          ReturnStatement(node) {
            if (node.argument === null) {
              return;
            }
            const owner = functionBoundary(node);
            reportFlow(node.argument, annotationTarget(owner?.returnType), "the return value");
          },
          ArrowFunctionExpression(node) {
            if (node.body.type === "BlockStatement") {
              return;
            }
            reportFlow(node.body, annotationTarget(node.returnType), "the return value");
          },
          TSAsExpression: checkAssertion,
          TSTypeAssertion: checkAssertion,
        };
      },
    },
    // Ported from anti-slop (https://github.com/dmmulroy/anti-slop).
    // Closes the two-step evasion of no-chained-type-assertions: widening a
    // known value into a broad const binding (`const tmp: unknown = value`)
    // and later asserting the binding back to a narrower type (`tmp as Foo`)
    // is the same evidence-fabrication as `value as unknown as Foo`.
    "no-widen-then-assert": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow widening a known value into a broad const binding and later asserting it back to a narrower type",
        },
        messages: {
          widenThenAssert:
            "Binding `{{name}}` discards type evidence and later recreates it with an assertion. Keep the precise type from initialization through use; parse boundary input once.",
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;

        // Like hasKnownEvidence, but returns the source-type annotation when
        // one exists (typed params/bindings count) and stays within the same
        // function boundary. Returns { type } on evidence, null otherwise.
        const knownValueEvidence = (expression, boundary, visitedVariables) => {
          // See through `!`/`satisfies` so a wrapped assertion like
          // `(value as Foo)!` is still recognized as the evidence assertion.
          const withoutPassthroughs = unwrapPassthroughWrappers(expression);
          if (
            withoutPassthroughs.type === "TSAsExpression" ||
            withoutPassthroughs.type === "TSTypeAssertion"
          ) {
            // An assertion to a broad type destroys evidence; a narrower one is evidence.
            return broadTypeKind(withoutPassthroughs.typeAnnotation) === null
              ? { type: withoutPassthroughs.typeAnnotation }
              : null;
          }
          const unwrapped = unwrapAssertions(expression);
          if (isKnownEvidenceExpression(unwrapped)) {
            return { type: null };
          }
          if (unwrapped.type !== "Identifier") {
            return null;
          }
          const variable = resolveVariable(sourceCode, unwrapped);
          if (variable === null || visitedVariables.has(variable)) {
            return null;
          }
          const annotatedIdentifier = variable.identifiers.find(
            (identifier) => identifier.typeAnnotation != null
          );
          if (annotatedIdentifier !== undefined) {
            const annotation = annotatedIdentifier.typeAnnotation.typeAnnotation;
            if (
              functionBoundary(annotatedIdentifier) !== boundary ||
              broadTypeKind(annotation) !== null
            ) {
              return null;
            }
            return { type: annotation };
          }
          // Destructured parameters carry their annotation on the pattern,
          // not the identifier: `({ value }: { value: Foo })`. Resolve the
          // member type from an inline literal annotation; named type
          // references stay unresolvable (conservative: miss, never
          // false-positive).
          for (const identifier of variable.identifiers) {
            // Walk outward through (possibly nested) object patterns,
            // collecting the member path innermost-first, until we reach the
            // pattern that carries the annotation:
            //   { nested: { value } }: { nested: { value: Foo } }
            // yields path [value, nested] anchored at the outer annotation.
            // Array patterns and computed keys abort (conservative).
            const path = [];
            let node = identifier;
            let annotation = null;
            let annotatedPattern = null;
            for (;;) {
              let holder = node.parent;
              if (holder.type === "AssignmentPattern" && holder.left === node) {
                node = holder;
                holder = node.parent;
              }
              if (
                holder.type !== "Property" ||
                holder.parent.type !== "ObjectPattern" ||
                holder.key.type !== "Identifier" ||
                holder.computed
              ) {
                break;
              }
              path.push(holder.key.name);
              node = holder.parent;
              const patternAnnotation = node.typeAnnotation?.typeAnnotation;
              if (patternAnnotation != null) {
                annotation = patternAnnotation;
                annotatedPattern = node;
                break;
              }
            }
            if (annotation === null || functionBoundary(annotatedPattern) !== boundary) {
              continue;
            }
            // Resolve the path outermost-first through inline type literals;
            // named type references stay unresolvable (conservative).
            let memberType = annotation;
            for (let i = path.length - 1; i >= 0; i -= 1) {
              if (memberType.type !== "TSTypeLiteral") {
                memberType = null;
                break;
              }
              const keyName = path[i];
              const member = memberType.members.find(
                (candidate) =>
                  candidate.type === "TSPropertySignature" &&
                  candidate.key.type === "Identifier" &&
                  candidate.key.name === keyName &&
                  candidate.typeAnnotation != null
              );
              if (member === undefined) {
                memberType = null;
                break;
              }
              memberType = member.typeAnnotation.typeAnnotation;
            }
            if (memberType === null) {
              continue;
            }
            return broadTypeKind(memberType) === null ? { type: memberType } : null;
          }
          const declarator = variableDeclarator(variable);
          if (
            declarator === null ||
            declarator.init === null ||
            !isStableConstVariable(variable, declarator) ||
            functionBoundary(declarator) !== boundary
          ) {
            return null;
          }
          return knownValueEvidence(
            declarator.init,
            boundary,
            new Set([...visitedVariables, variable])
          );
        };

        // A stable const whose declared annotation (or initializer assertion)
        // erases known evidence into a broad type.
        const widenedBinding = (variable) => {
          const declarator = variableDeclarator(variable);
          if (
            declarator === null ||
            declarator.id.type !== "Identifier" ||
            declarator.init === null ||
            !isStableConstVariable(variable, declarator)
          ) {
            return null;
          }
          const boundary = functionBoundary(declarator);
          const declaredType = declarator.id.typeAnnotation?.typeAnnotation;
          // `const tmp = (value as unknown)!` widens exactly like
          // `const tmp = value as unknown`; see through transparent wrappers.
          const init = unwrapPassthroughWrappers(declarator.init);
          const initAssertion =
            init.type === "TSAsExpression" || init.type === "TSTypeAssertion" ? init : null;
          const initBroadKind =
            initAssertion === null ? null : broadTypeKind(initAssertion.typeAnnotation);
          const declaredBroadKind = declaredType === undefined ? null : broadTypeKind(declaredType);
          const broadKind = declaredBroadKind ?? initBroadKind;
          if (broadKind === null) {
            return null;
          }
          const originalExpression =
            initAssertion !== null && initBroadKind !== null ? initAssertion.expression : init;
          const evidence = knownValueEvidence(originalExpression, boundary, new Set([variable]));
          if (evidence === null) {
            return null;
          }
          return { broadKind, evidence, declaredAt: declarator.range[1], boundary };
        };

        const normalizedTypeText = (type) =>
          sourceCode.text.slice(type.range[0], type.range[1]).replace(/\s+/gu, "");

        const isDefinitelyObjectType = (type) => {
          const unwrapped = unwrapReadonlyOperator(type);
          switch (unwrapped.type) {
            case "TSArrayType":
            case "TSConstructorType":
            case "TSFunctionType":
            case "TSMappedType":
            case "TSObjectKeyword":
            case "TSTupleType":
              return true;
            case "TSTypeLiteral":
              return unwrapped.members.length > 0;
            case "TSIntersectionType":
              return unwrapped.types.every(isDefinitelyObjectType);
            default:
              return false;
          }
        };

        const isDefinitelyNarrowerRecordType = (type) => {
          const unwrapped = unwrapReadonlyOperator(type);
          if (unwrapped.type === "TSTypeLiteral") {
            return unwrapped.members.some((member) => member.type !== "TSIndexSignature");
          }
          const name = typeReferenceName(unwrapped);
          if (name === "Readonly") {
            const [inner] = typeArgumentsOf(unwrapped);
            return inner !== undefined && isDefinitelyNarrowerRecordType(inner);
          }
          if (name !== "Record") {
            return false;
          }
          const parameters = typeArgumentsOf(unwrapped);
          return parameters.length === 2 && !isUnknownOrAnyType(parameters[1]);
        };

        const assertionIsNarrower = (broadKind, evidence, assertedType) => {
          if (broadTypeKind(assertedType) !== null) {
            return false;
          }
          if (broadKind === "top") {
            return true;
          }
          if (
            evidence.type !== null &&
            normalizedTypeText(evidence.type) === normalizedTypeText(assertedType)
          ) {
            return true;
          }
          if (broadKind === "object") {
            return isDefinitelyObjectType(assertedType);
          }
          return isDefinitelyNarrowerRecordType(assertedType);
        };

        const checkAssertion = (node) => {
          const expression = unwrapAssertions(node.expression);
          if (expression.type !== "Identifier") {
            return;
          }
          const variable = resolveVariable(sourceCode, expression);
          if (variable === null) {
            return;
          }
          const widened = widenedBinding(variable);
          if (
            widened === null ||
            node.range[0] <= widened.declaredAt ||
            functionBoundary(node) !== widened.boundary ||
            !assertionIsNarrower(widened.broadKind, widened.evidence, node.typeAnnotation)
          ) {
            return;
          }
          context.report({
            node,
            messageId: "widenThenAssert",
            data: { name: expression.name },
          });
        };

        return {
          TSAsExpression: checkAssertion,
          TSTypeAssertion: checkAssertion,
        };
      },
    },
    // Ported from anti-slop (https://github.com/dmmulroy/anti-slop).
    // `type Foo = unknown` conceals the top type behind a name, so call sites
    // look typed while carrying no information. Keep `unknown` visible at the
    // parsing boundary or use the parsed owner type.
    "no-unknown-type-aliases": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow type aliases that resolve to bare `unknown`",
        },
        messages: {
          unknownAlias:
            "Type alias `{{alias}}` hides `unknown`. Keep `unknown` explicit at the parsing boundary; otherwise use the parsed owner type.",
        },
      },
      create(context) {
        // Visit every alias declaration (module, function, block, namespace
        // scope), not just Program.body, then evaluate once at Program:exit
        // so transitive chains resolve regardless of declaration order.
        const AMBIGUOUS = Symbol("ambiguous");
        const aliasesByName = new Map();
        const allAliases = [];
        return {
          TSTypeAliasDeclaration(node) {
            allAliases.push(node);
            // Name-based resolution is scope-insensitive; treat duplicate
            // names as unresolvable rather than guessing which shadows which.
            aliasesByName.set(node.id.name, aliasesByName.has(node.id.name) ? AMBIGUOUS : node);
          },
          "Program:exit"() {
            const resolvesToUnknown = (type, visited) => {
              if (type.type === "TSUnknownKeyword") {
                return true;
              }
              const name = typeReferenceName(type);
              if (name === null || visited.has(name) || typeArgumentsOf(type).length > 0) {
                return false;
              }
              const alias = aliasesByName.get(name);
              if (alias === undefined || alias === AMBIGUOUS || alias.typeParameters != null) {
                return false;
              }
              return resolvesToUnknown(alias.typeAnnotation, new Set([...visited, name]));
            };
            for (const alias of allAliases) {
              if (resolvesToUnknown(alias.typeAnnotation, new Set([alias.id.name]))) {
                context.report({
                  node: alias.id,
                  messageId: "unknownAlias",
                  data: { alias: alias.id.name },
                });
              }
            }
          },
        };
      },
    },
    // Ported from anti-slop (https://github.com/dmmulroy/anti-slop).
    // The bare `object` type carries almost no information (no property is
    // accessible) while still excluding primitives, so it is neither a safe
    // boundary type (`unknown` is) nor a useful contract (a named type is).
    "no-object-parameters": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow the broad `object` type on function parameters",
        },
        messages: {
          objectParameter:
            "Parameter `{{parameter}}` uses the broad `object` type. Accept a named owner type, or `unknown` plus parsing at the boundary.",
        },
      },
      create(context) {
        const parameterAnnotation = (parameter) => {
          if (parameter.type === "TSParameterProperty") {
            return parameterAnnotation(parameter.parameter);
          }
          if (parameter.type === "AssignmentPattern") {
            return parameter.left.typeAnnotation;
          }
          return parameter.typeAnnotation;
        };
        const isObjectType = (type) => {
          if (type.type === "TSObjectKeyword") {
            return true;
          }
          if (type.type === "TSUnionType") {
            return type.types.some(isObjectType);
          }
          return false;
        };
        const checkParameters = (node) => {
          for (const parameter of node.params) {
            const annotation = parameterAnnotation(parameter);
            if (annotation != null && isObjectType(annotation.typeAnnotation)) {
              context.report({
                node: parameter,
                messageId: "objectParameter",
                data: {
                  parameter: parameter.type === "Identifier" ? parameter.name : "(destructured)",
                },
              });
            }
          }
        };
        return {
          ArrowFunctionExpression: checkParameters,
          FunctionDeclaration: checkParameters,
          FunctionExpression: checkParameters,
          TSDeclareFunction: checkParameters,
          TSEmptyBodyFunctionExpression: checkParameters,
          TSMethodSignature: checkParameters,
          TSFunctionType: checkParameters,
          TSCallSignatureDeclaration: checkParameters,
          TSConstructSignatureDeclaration: checkParameters,
          TSConstructorType: checkParameters,
        };
      },
    },
    // Emoji render differently per platform and font, so UI icons and status marks are SVG
    // (lucide-react or src/browser/components/icons/). Text that a tool or agent supplies goes
    // through EmojiIcon, which maps each emoji to an SVG icon. Only emoji-presentation characters
    // count: text symbols such as a star or a multiplication sign are ordinary glyphs.
    "no-emoji-in-jsx": {
      meta: {
        type: "problem",
        docs: { description: "Disallow emoji characters in rendered JSX text" },
        messages: {
          emoji:
            "Do not render emoji as UI icons or status marks: use an SVG icon (lucide-react or src/browser/components/icons/). For emoji text that a tool or agent supplies, render it through EmojiIcon and extend its map.",
        },
      },
      create(context) {
        const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F/u;
        const check = (node, text) => {
          if (typeof text === "string" && EMOJI.test(text)) {
            context.report({ node, messageId: "emoji" });
          }
        };
        const inJsx = (node) =>
          node.parent?.type === "JSXExpressionContainer" || node.parent?.type === "JSXAttribute";
        return {
          JSXText: (node) => check(node, node.value),
          Literal: (node) => {
            if (inJsx(node)) check(node, node.value);
          },
          TemplateLiteral: (node) => {
            if (inJsx(node)) for (const quasi of node.quasis) check(node, quasi.value.cooked);
          },
        };
      },
    },
    // HistoryService is plain local disk I/O, so tests use a real one from
    // createTestHistoryService() (src/node/services/testHistoryService.ts): seed with
    // appendToHistory, inject errors with spyOn(...).mockRejectedValueOnce, and assert by reading
    // history back. A cast double drifts from the real partial/commit lifecycle.
    "no-history-service-double": {
      meta: {
        type: "problem",
        docs: { description: "Disallow hand-built HistoryService doubles in tests" },
        messages: {
          double:
            "Do not build a HistoryService double. Use createTestHistoryService() from src/node/services/testHistoryService.ts; seed it with appendToHistory(), inject errors with spyOn(historyService, method).mockRejectedValueOnce(), and assert by reading history back.",
        },
      },
      create(context) {
        const namesHistoryService = (type) =>
          type?.type === "TSTypeReference" &&
          ((type.typeName.type === "Identifier" && type.typeName.name === "HistoryService") ||
            (type.typeName.type === "Identifier" &&
              ["Partial", "Pick", "Omit"].includes(type.typeName.name) &&
              (type.typeArguments ?? type.typeParameters)?.params?.some(namesHistoryService)));
        const check = (node) => {
          if (namesHistoryService(node.typeAnnotation)) {
            context.report({ node, messageId: "double" });
          }
        };
        return { TSAsExpression: check, TSSatisfiesExpression: check, TSTypeAssertion: check };
      },
    },
    // Raw HTML sinks take repo-controlled text (paths, diffs, branch names) as attacker input.
    // Each sink needs a `SECURITY AUDIT` comment just above it that names its sanitizer or trust
    // boundary. A sink whose value is a constant string has no input and needs none.
    "require-html-sink-audit": {
      meta: {
        type: "problem",
        docs: { description: "Require a SECURITY AUDIT comment at every raw HTML sink" },
        messages: {
          unaudited:
            "Raw HTML sink without a `SECURITY AUDIT` comment in the {{lines}} lines above it. Prefer React element trees (React escapes them). If raw HTML is unavoidable, sanitize it and write a `// SECURITY AUDIT: ...` comment that names the sanitizer or trust boundary.",
        },
      },
      create(context) {
        const LOOKBACK_LINES = 15;
        const sourceCode = context.sourceCode ?? context.getSourceCode();
        const isConstant = (value) =>
          value != null &&
          ((value.type === "Literal" && typeof value.value === "string") ||
            (value.type === "TemplateLiteral" && value.expressions.length === 0));
        const audited = (node) => {
          const line = node.loc.start.line;
          return sourceCode
            .getAllComments()
            .some(
              (comment) =>
                comment.value.includes("SECURITY AUDIT") &&
                comment.loc.end.line <= line &&
                comment.loc.end.line >= line - LOOKBACK_LINES
            );
        };
        const report = (node) => {
          if (!audited(node)) {
            context.report({ node, messageId: "unaudited", data: { lines: LOOKBACK_LINES } });
          }
        };
        const memberName = (member) =>
          member.type === "MemberExpression" &&
          !member.computed &&
          member.property.type === "Identifier"
            ? member.property.name
            : null;
        return {
          JSXAttribute: (node) => {
            if (
              node.name.type === "JSXIdentifier" &&
              node.name.name === "dangerouslySetInnerHTML"
            ) {
              report(node);
            }
          },
          Property: (node) => {
            // `{ dangerouslySetInnerHTML: ... }` spread into JSX props.
            if (
              !node.computed &&
              ((node.key.type === "Identifier" && node.key.name === "dangerouslySetInnerHTML") ||
                (node.key.type === "Literal" && node.key.value === "dangerouslySetInnerHTML"))
            ) {
              report(node);
            }
          },
          AssignmentExpression: (node) => {
            const name = memberName(node.left);
            if ((name === "innerHTML" || name === "outerHTML") && !isConstant(node.right)) {
              report(node);
            }
          },
          CallExpression: (node) => {
            if (
              memberName(node.callee) === "insertAdjacentHTML" &&
              !isConstant(node.arguments[1])
            ) {
              report(node);
            }
          },
        };
      },
    },
  },
};

export default localPlugin;
