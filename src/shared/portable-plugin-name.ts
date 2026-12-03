import portableSchema from "../../schemas/agent-plugins-manifest.schema.json" with { type: "json" };

export const portablePluginNameSchema = portableSchema.properties.name;
const PORTABLE_NAME = new RegExp(portablePluginNameSchema.pattern, "u");

export function isPortablePluginName(value: unknown): value is string {
  return typeof value === "string" && value.length <= portablePluginNameSchema.maxLength && PORTABLE_NAME.test(value);
}
