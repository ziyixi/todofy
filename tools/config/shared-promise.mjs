// The rule house/no-shared-promise of the `worker` preset (rule LINT-TS of tools/rules/rules.toml): no value that
// outlives a request holds a promise a request made.
//
// workerd ends a request once its caller has gone, and a promise that request made then never settles. A module
// variable, or a variable a factory's returned functions share, keeps such a promise for the whole isolate, so every
// later request that awaits it hangs or fails (#848: sign-in failed for everyone; #951: private calls were refused).
// Keep the answer once it is there, or keep the state in a Durable Object, whose requests share one context.
//
// Flagged, by type:
//   - a module's or a factory's `let` that is a promise, or its Map, Set, array or record of promises;
//   - a module's object with a promise in a field, instances of this repository's classes included.
// A factory is a function that returns functions, alone or in an object; its variable counts when an inner function
// uses it. A `const` that is itself a promise passes: it is made once, as the module loads or the factory is called.
// A class field passes where it is declared, since a Durable Object's is fine. A variable that only a Durable Object
// or only in-memory work (Web Crypto) reaches is fine too: say so on an eslint-disable-next-line.
import ts from 'typescript';

const PROMISES = new Set(['Promise', 'PromiseLike']);
const CONTAINERS = new Set([
  'Array',
  'ReadonlyArray',
  'Map',
  'ReadonlyMap',
  'WeakMap',
  'Set',
  'ReadonlySet',
  'WeakRef',
]);
// Deep enough for a map of records of promises; a type nested further is a library's own business.
const MAX_DEPTH = 5;

/** Whether the type is declared in a source file, not a library's or generated declaration file. */
function declaredHere(type) {
  const declarations = type.getSymbol()?.declarations ?? [];
  return declarations.length > 0 && declarations.every((node) => !node.getSourceFile().isDeclarationFile);
}

/** A type's parts when it is a union or an intersection, else the type itself. */
function parts(type) {
  return type.isUnionOrIntersection() ? type.types : [type];
}

function isPromise(type) {
  return parts(type).some((part) => PROMISES.has(part.getSymbol()?.name));
}

/** The types a container's elements, values or keys have; none for any other type. */
function contents(checker, type) {
  const container = checker.isTupleType(type) || CONTAINERS.has(type.getSymbol()?.name);
  const elements = container ? checker.getTypeArguments(type) : [];
  return [...elements, ...checker.getIndexInfosOfType(type).map((info) => info.type)];
}

/** Whether a value of this type holds a promise: is one, or a container of them, or (with `fields`) has one in a field. */
function holdsPromise(checker, type, fields, depth = 0, seen = new Set()) {
  if (depth > MAX_DEPTH || seen.has(type)) return false;
  seen.add(type);
  const holds = (inner) => holdsPromise(checker, inner, fields, depth + 1, seen);
  if (type.isUnionOrIntersection()) return type.types.some(holds);
  if ((type.flags & ts.TypeFlags.Object) === 0) return false;
  if (isPromise(type)) return true;
  // A function that returns a promise holds none.
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return false;
  if (contents(checker, type).some(holds)) return true;
  return (
    fields && declaredHere(type) && type.getProperties().some((property) => holds(checker.getTypeOfSymbol(property)))
  );
}

/** Whether calling the function gives its caller functions: one alone, or an object of this repository with one. */
function returnsFunctions(checker, tsFunction) {
  const signature = checker.getSignatureFromDeclaration(tsFunction);
  if (signature === undefined) return false;
  const returned = checker.getReturnTypeOfSignature(signature);
  return parts(checker.getAwaitedType(returned) ?? returned).some(
    (part) =>
      part.getCallSignatures().length > 0 ||
      (declaredHere(part) &&
        part.getProperties().some((property) => checker.getTypeOfSymbol(property).getCallSignatures().length > 0)),
  );
}

export const noSharedPromise = {
  meta: {
    type: 'problem',
    docs: { description: 'No value that outlives a request holds a promise a request made.' },
    messages: {
      shared:
        "'{{name}}' outlives a request and holds a promise: once the request that made it ends, it never settles for the others. Keep the answer instead, or move the state into a Durable Object.",
    },
    schema: [],
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    // Files the preset lints without types (configuration, Node scripts): never a Worker's source.
    if (!services?.program) return {};
    const checker = services.program.getTypeChecker();

    /** Whether the function's inner functions outlive its call, and so does the variable one of them uses. */
    function isFactoryState(variable) {
      const scope = variable.scope.variableScope;
      if (!variable.references.some((reference) => reference.from.variableScope !== scope)) return false;
      const tsFunction = services.esTreeNodeToTSNodeMap.get(scope.block);
      return tsFunction !== undefined && ts.isFunctionLike(tsFunction) && returnsFunctions(checker, tsFunction);
    }

    return {
      VariableDeclarator(node) {
        for (const variable of context.sourceCode.getDeclaredVariables(node)) {
          const name = variable.identifiers[0];
          const type = services.getTypeAtLocation(name);
          if (node.parent.kind === 'const' && isPromise(type)) continue;
          const module = ['module', 'global'].includes(variable.scope.variableScope.type);
          if (holdsPromise(checker, type, module) && (module || isFactoryState(variable)))
            context.report({ node: name, messageId: 'shared', data: { name: name.name } });
        }
      },
    };
  },
};
