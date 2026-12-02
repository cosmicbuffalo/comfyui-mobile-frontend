// Lists the types with native controls or other dedicated UI in the app.
// The desktop host uses the generated list to skip those types.
//
//   node scripts/native-node-types.mjs          # print
//   node scripts/native-node-types.mjs --write  # regenerate the TS file
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// From a string, not `new URL(...)`: under jsdom the URL global is jsdom's.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(root, 'src');
// Only UI code counts: a type that utils/ special-cases for queueing still
// has no mobile panel of its own.
const UI_DIRS = ['components'].map(d => join(SRC, d));
const REGISTRY = join(SRC, 'components', 'WorkflowPanel', 'NodeCard', 'nodeControls.tsx');
const OUT = join(SRC, 'domHost', 'nativeNodeTypes.generated.ts');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === '__tests__' || name === 'domHost') continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const TYPE_REF = String.raw`(?:node|n|target|source|inner|candidate|owner|host|def|item|entry|widgetNode|origin|consumer|producer|upstream|downstream|other|nodeInfo|workflowNode)\??\.(?:type|class_type)|nodeType|classType|class_type|comfyClass`;

function registeredNodeTypes() {
  const { config } = ts.readConfigFile(join(root, 'tsconfig.app.json'), ts.sys.readFile);
  const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, root);
  const program = ts.createProgram([REGISTRY], { ...options, types: [] });
  const source = program.getSourceFile(REGISTRY);
  const declaration = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .find(({ name }) => ts.isIdentifier(name) && name.text === 'nodeControls');
  const registry = declaration?.initializer;
  if (!registry || !ts.isObjectLiteralExpression(registry)) throw new Error('Expected a nodeControls object literal');

  // Resolve imported string constants without evaluating React or its imports.
  const checker = program.getTypeChecker();
  const strings = expr => {
    const e = ts.skipOuterExpressions(expr);
    if (ts.isNewExpression(e)) return e.arguments.flatMap(strings);
    if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap(strings);
    if (ts.isSpreadElement(e)) return strings(e.expression);
    const type = checker.getTypeAtLocation(e);
    if (type.isStringLiteral()) return [type.value];
    let symbol = checker.getSymbolAtLocation(e);
    if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const init = symbol?.valueDeclaration?.initializer;
    if (init) return strings(init);
    throw new Error(`Cannot resolve node types from: ${e.getText()}`);
  };
  return registry.properties.flatMap(property => {
    // `...forTypes(SET, control)`: one entry for every type in SET.
    if (ts.isSpreadAssignment(property)) return strings(property.expression.arguments[0]);
    const { name } = property;
    if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) return [name.text];
    if (name && ts.isComputedPropertyName(name)) {
      const type = checker.getTypeAtLocation(name.expression);
      if (type.isStringLiteral()) return [type.value];
    }
    throw new Error(`Expected a node type as a registry key: ${name?.getText(source) ?? 'spread'}`);
  });
}

export function scanNativeNodeTypes(files = UI_DIRS.flatMap(d => walk(d))) {
  const texts = files.filter(f => f !== REGISTRY).map(f => readFileSync(f, 'utf8'));
  // Constants and sets are declared in utils/ and imported by the UI.
  const declarations = walk(SRC).map(f => readFileSync(f, 'utf8'));
  const consts = new Map();
  const sets = new Map();
  for (const s of declarations) {
    for (const m of s.matchAll(/(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*'([^']+)'/g)) consts.set(m[1], m[2]);
    for (const m of s.matchAll(/(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*(?:new Set(?:<[^>]*>)?\(\s*)?\[([^\]]*)\]/g)) sets.set(m[1], m[2]);
  }
  const literals = body => [...body.matchAll(/'([^']+)'|\b([A-Z][A-Z0-9_]{2,})\b/g)].map(m => m[1] ?? consts.get(m[2])).filter(Boolean);
  const found = new Set();
  // Named constants are deliberate: kept even with spaces or parentheses.
  const resolved = new Set();
  const add = (literal, id) => literal ? found.add(literal) : resolved.add(consts.get(id));
  const ref = new RegExp(String.raw`(?:${TYPE_REF})\s*[!=]==?\s*(?:'([^']+)'|([A-Z][A-Z0-9_]+)\b)`, 'g');
  const refRev = new RegExp(String.raw`(?:'([^']+)'|\b([A-Z][A-Z0-9_]+))\s*[!=]==?\s*(?:${TYPE_REF})`, 'g');
  const has = new RegExp(String.raw`(?:\[([^\]]*)\]|\b([A-Z][A-Z0-9_]+))\s*\)?\.(?:has|includes)\(\s*(?:${TYPE_REF})\s*\)`, 'g');
  for (const s of texts) {
    for (const m of s.matchAll(ref)) add(m[1], m[2]);
    for (const m of s.matchAll(refRev)) add(m[1], m[2]);
    for (const m of s.matchAll(has)) for (const v of literals(m[1] ?? sets.get(m[2]) ?? '')) found.add(v);
    for (const sw of s.matchAll(new RegExp(String.raw`switch\s*\(\s*(?:${TYPE_REF})\s*\)\s*\{([\s\S]*?)\n\s*\}`, 'g')))
      for (const m of sw[1].matchAll(/case\s+'([^']+)'/g)) found.add(m[1]);
  }
  resolved.delete(undefined);
  // Node class names only: no spaces, starts with a letter or underscore. A
  // plain lower-case word (`text`, `codeSpan`, `file`) is some other `type`
  // field's value -- a markdown token, a menu row, a file kind -- caught by
  // the generic names in TYPE_REF; no node the card special-cases is named so.
  const named = [...found].filter(v => /^[A-Za-z_][\w.\-|]*$/.test(v) && v.length > 1 && !/^[a-z][A-Za-z]*$/.test(v));
  return [...new Set([...registeredNodeTypes(), ...named, ...resolved, ...shapeRenderedTypes()])].sort();
}

/**
 * Types the card draws by what they output rather than by a name check in
 * components/: the saved-text preview (its names live in utils/) and the
 * a_images/b_images comparer, whose name test is a regex. Listed so their
 * packs' desktop panels (a text box, a canvas) are not drawn over them.
 */
export function shapeRenderedTypes() {
  const text = readFileSync(join(SRC, 'utils', 'savedTextPreview.ts'), 'utf8');
  const set = text.match(/const\s+SAVED_TEXT_NODES\s*=\s*new Set\(\[([^\]]*)\]/);
  if (!set) throw new Error('SAVED_TEXT_NODES not found in src/utils/savedTextPreview.ts');
  const savedText = [...set[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  // And the TEXT_PREVIEW rows that keep a property.
  for (const m of text.matchAll(/^\s*'?([\w ]+)'?:\s*\{\s*property:/gm)) savedText.push(m[1]);
  // Comparers that match the card's name test, send a_images/b_images, and
  // whose pack draws the same slider in a panel of its own (llm-toolkit's is
  // rgthree's). Others keep their panels: Deno's type fails the name test, so
  // its panel is the only view.
  return [...savedText, 'Image Comparer (rgthree)', 'ImageComparer'];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const types = scanNativeNodeTypes();
  if (process.argv.includes('--write')) {
    writeFileSync(OUT, `// Generated by scripts/native-node-types.mjs --write. Do not edit.\n// Node types with native controls or other dedicated UI.\nexport const NATIVE_NODE_TYPES: ReadonlySet<string> = new Set([\n${types.map(t => `  ${JSON.stringify(t)},`).join('\n')}\n]);\n`);
    console.log(`wrote ${types.length} types to ${relative(root, OUT)}`);
  } else console.log(types.join('\n'));
}
