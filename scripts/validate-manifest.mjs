import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import contracts from "../src/contracts.js";

const manifestURL = new URL("../pluginbridge-plugin.yaml", import.meta.url);
const schemaURL = new URL("../conformance/manifest.schema.json", import.meta.url);
const { buildCapability } = contracts;

class InvalidManifest extends Error {}

function fail(path, message) {
  throw new InvalidManifest(path + ": " + message);
}

// This manifest uses block maps, scalars and flow collections. Scan flow
// separators outside quoted strings so commas in a command argument survive.
function flowItems(source) {
  if (!source.trim()) return [];
  let quote = "";
  let depth = 0;
  let start = 0;
  const parts = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === "'" && quote === "'" && source[i + 1] === "'") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote || depth !== 0) throw new Error("unclosed flow collection or string");
  parts.push(source.slice(start).trim());
  if (parts.at(-1) === "") parts.pop(); // YAML permits a trailing comma.
  return parts;
}

function pair(map, source) {
  const quoted = source.startsWith('"') || source.startsWith("'");
  const match = quoted
    ? /^("(?:\\.|[^"\\])*"|'(?:''|[^'])*')\s*:\s*(.*)$/u.exec(source)
    : /^(.+?):(?:\s+(.*)|$)/u.exec(source);
  if (!match) throw new Error("expected a mapping key followed by a colon");
  const [, rawKey, value] = match;
  const key = quoted ? scalar(rawKey) : rawKey.trimEnd();
  if (!quoted && /^(?:[-?:](?:\s|$)|[\[\]{},#&*!|>%@\x60])/u.test(key)) throw new Error("invalid plain mapping key " + key);
  if (Object.hasOwn(map, key)) throw new Error("duplicate key " + key);
  map[key] = value ? scalar(value.trim()) : null;
  return value ? null : key;
}

function scalar(value) {
  if (!value) throw new Error("missing scalar");
  if (value.startsWith('"')) return JSON.parse(value);
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/u.test(value)) throw new Error("invalid single-quoted string");
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) throw new Error("unclosed flow sequence");
    return flowItems(value.slice(1, -1)).map(scalar);
  }
  if (value.startsWith("{")) {
    if (!value.endsWith("}")) throw new Error("unclosed flow mapping");
    const map = Object.create(null);
    for (const item of flowItems(value.slice(1, -1))) pair(map, item);
    return map;
  }
  if (/^(true|false)$/iu.test(value)) return value.toLowerCase() === "true";
  if (/^(null|~)$/iu.test(value)) return null;
  if (/^[-+]?\d+(?:\.\d+)?(?:e[-+]?\d+)?$/iu.test(value)) return Number(value);
  if (/^[!&*|>]|:\s/u.test(value)) throw new Error("unsupported YAML scalar " + value);
  return value;
}

export function parseManifest(source) {
  const root = Object.create(null);
  const stack = [{ indent: 0, map: root }];
  let childKey = null;
  for (const [i, raw] of source.split(/\r?\n/u).entries()) {
    const line = raw.replace(/("(?:\\.|[^"\\])*"|'(?:''|[^'])*')|(?:^|\s+)#.*$/gu, (m, quoted) => quoted || "").trimEnd();
    if (!line) continue;
    try {
      if (/^ *\t/u.test(line)) throw new Error("tab in indentation");
      const indent = line.length - line.trimStart().length;
      let frame = stack.at(-1);
      if (indent > frame.indent) {
        if (childKey === null) throw new Error("unexpected indentation");
        const map = Object.create(null);
        frame.map[childKey] = map;
        stack.push({ indent, map });
      } else {
        while (indent < frame.indent) {
          stack.pop();
          frame = stack.at(-1);
        }
        if (indent !== frame.indent) throw new Error("inconsistent indentation");
      }
      childKey = pair(stack.at(-1).map, line.trimStart());
    } catch (error) {
      fail("line " + (i + 1), error.message);
    }
  }
  return root;
}

function closedObject(properties, required = []) {
  return { type: "object", properties, required, additionalProperties: false };
}

function fields(names, schema) {
  return Object.fromEntries(names.map((name) => [name, schema]));
}

// prism-rokid/prism-plugin-sdk d98a759, conformance/manifest.schema.json.
// The published SDK omits the schema, so the same rules ship with the CLI.
const version = { type: "string", pattern: "^[0-9]+\\.[0-9]+\\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$" };
const iconURL = { type: "string", maxLength: 1024, pattern: "^https://[^\\s/@?#]+(?:[/?#][^\\s]*)?$" };
const text = { type: "string", maxLength: 4096 };
const modeName = { type: "string", minLength: 1, maxLength: 128 };
const modes = { type: "array", uniqueItems: true, items: modeName };
const controls = closedObject(fields(["model", "reasoning", "permission"], { enum: ["stable", "interactive"] }));
const operations = closedObject(fields(["rename", "pin", "archive", "delete"], { enum: ["direct", "menu", "unsupported"] }));
const capabilityNames = [
  "native_visible_input", "native_visible_output", "can_attach_session", "can_start_session_with_message",
  "can_open_draft", "can_list_sessions", "can_read_history", "can_interrupt", "can_approval",
  "can_forward_sync", "can_reverse_sync", "can_plugin_wide_watch", "can_wait_run", "can_read_status",
  "can_control_session", "can_open_managed_terminal",
];
const manifestSchema = closedObject({
  schema_version: { const: 1 },
  plugin_protocol_version: { const: "4" },
  id: { type: "string", pattern: "^[a-z][a-z0-9._-]{0,127}$" },
  display_name: { type: "string", minLength: 1, maxLength: 256 },
  description: text,
  version,
  min_hub_version: version,
  icon_url: iconURL,
  icon_svg_url: iconURL,
  integration_mode: { enum: ["protocol-native", "desktop-automation"] },
  transport: { enum: ["process", "stdio"] },
  command: { type: "array", minItems: 1, items: { type: "string", minLength: 1, maxLength: 4096 } },
  socket_path: text,
  endpoint: text,
  mode: modeName,
  runtime_modes: modes,
  managed_terminal_modes: modes,
  default_runtime_mode: modeName,
  runtime_controls: { type: "object", additionalProperties: controls },
  runtime_operations: { type: "object", additionalProperties: operations },
  managed_launch: { type: "boolean" },
  runtime_dependencies: closedObject({ node: { type: "string", minLength: 1, maxLength: 128 } }),
  capabilities: closedObject(fields(capabilityNames, { type: "boolean" })),
}, ["id", "display_name", "version", "integration_mode", "transport", "command", "capabilities"]);

const capability = buildCapability({ available: true });
const capabilityFields = Object.entries(capability).filter(([key, value]) => typeof value === "boolean" && key !== "Available");
const expectedFlags = Object.fromEntries(capabilityFields.map(([key, value]) => [
  key.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").replace(/([A-Z])([A-Z][a-z])/gu, "$1_$2").toLowerCase(), { const: value },
]));

const probeFlags = closedObject(expectedFlags, Object.keys(expectedFlags));

const supportedKeywords = new Set([
  "$schema", "$id", "$ref", "$defs", "definitions", "$comment", "title", "description", "examples", "default",
  "type", "const", "enum", "minLength", "maxLength", "pattern", "minimum", "maximum",
  "minItems", "maxItems", "items", "uniqueItems", "minProperties", "maxProperties", "required",
  "properties", "propertyNames", "patternProperties", "additionalProperties", "allOf", "anyOf", "oneOf",
  "not", "if", "then", "else",
]);

// JSON objects are unordered. This also compares the parser's null-prototype
// mappings with ordinary objects in a JSON schema.
function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

function matchesType(value, type) {
  if (Array.isArray(type)) return type.some((t) => matchesType(value, t));
  if (type === "integer") return Number.isInteger(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  if (type === "null") return value === null;
  return typeof value === type;
}

function validate(value, schema, path, root = schema) {
  if (schema === true) return;
  if (schema === false) fail(path, "property is not allowed");
  for (const keyword of Object.keys(schema)) {
    if (!supportedKeywords.has(keyword)) throw new Error("Unsupported manifest schema keyword " + keyword + " at " + path);
  }
  const check = (sub) => validate(value, sub, path, root);
  function matches(sub) {
    try {
      check(sub);
      return true;
    } catch (error) {
      if (error instanceof InvalidManifest) return false;
      throw error;
    }
  }
  if (schema.$ref) {
    if (!schema.$ref.startsWith("#/")) throw new Error("Unsupported schema reference " + schema.$ref);
    const ref = schema.$ref.slice(2).split("/").reduce((node, key) => node[key.replaceAll("~1", "/").replaceAll("~0", "~")], root);
    check(ref);
  }
  schema.allOf?.forEach(check);
  if (schema.anyOf && !schema.anyOf.some(matches)) fail(path, "no schema alternative matches");
  if (schema.oneOf && schema.oneOf.filter(matches).length !== 1) fail(path, "expected exactly one schema alternative to match");
  if (schema.not !== undefined && matches(schema.not)) fail(path, "value is excluded");
  if (schema.if !== undefined) {
    const branch = matches(schema.if) ? schema.then : schema.else;
    if (branch !== undefined) check(branch);
  }
  if (schema.type && !matchesType(value, schema.type)) fail(path, "expected " + schema.type);
  if (Object.hasOwn(schema, "const") && !equal(value, schema.const)) fail(path, "expected " + JSON.stringify(schema.const));
  if (schema.enum && !schema.enum.some((item) => equal(value, item))) fail(path, "expected one of " + schema.enum.join(", "));
  if (typeof value === "number" && (value < schema.minimum || value > schema.maximum)) fail(path, "number outside allowed range");
  if (typeof value === "string") {
    const length = [...value].length;
    if (length < schema.minLength || length > schema.maxLength) fail(path, "invalid string length");
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) fail(path, "must match " + schema.pattern);
  }
  if (Array.isArray(value)) {
    if (value.length < schema.minItems || value.length > schema.maxItems) fail(path, "invalid array length");
    if (schema.uniqueItems && value.some((item, i) => value.slice(0, i).some((other) => equal(item, other)))) fail(path, "duplicate array item");
    if (schema.items !== undefined) value.forEach((item, i) => validate(item, schema.items, path + "[" + i + "]", root));
  }
  if (matchesType(value, "object")) {
    const size = Object.keys(value).length;
    if (size < schema.minProperties || size > schema.maxProperties) fail(path, "invalid number of properties");
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) fail(path + "." + key, "required property is missing");
    }
    for (const [key, item] of Object.entries(value)) {
      const field = path + "." + key;
      if (schema.propertyNames !== undefined) validate(key, schema.propertyNames, field, root);
      let matched = false;
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        validate(item, schema.properties[key], field, root);
        matched = true;
      }
      for (const [pattern, sub] of Object.entries(schema.patternProperties ?? {})) {
        if (new RegExp(pattern, "u").test(key)) {
          validate(item, sub, field, root);
          matched = true;
        }
      }
      if (!matched && schema.additionalProperties !== undefined) validate(item, schema.additionalProperties, field, root);
    }
  }
}

export function validateManifest(manifest) {
  validate(manifest, manifestSchema, "manifest");
  try {
    const official = JSON.parse(readFileSync(schemaURL, "utf8"));
    validate(manifest, official, "manifest");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  validate(manifest.id, { const: capability.PluginID }, "manifest.id");
  validate(manifest.integration_mode, { const: capability.IntegrationMode }, "manifest.integration_mode");
  validate(manifest.capabilities, probeFlags, "manifest.capabilities");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    validateManifest(parseManifest(readFileSync(manifestURL, "utf8")));
    process.stdout.write("Antigravity manifest and probe capabilities match.\n");
  } catch (error) {
    process.stderr.write("Invalid pluginbridge-plugin.yaml: " + error.message + "\n");
    process.exitCode = 1;
  }
}
