/** A minimal archive in the `app.asar` layout: a size pickle, a header pickle holding JSON that names `label`, then the
 * body. A different label gives a different header. */
export function asarFixture(label: string, body = ""): Buffer {
  const components = label.split("/");
  const headers = components.reduceRight<object>((entry, component) => ({ files: { [component]: entry } }),
    { size: Buffer.byteLength(body), offset: "0" });
  const json = Buffer.from(JSON.stringify(headers));
  const padding = (4 - (json.length % 4)) % 4;
  const header = Buffer.alloc(8 + json.length + padding);
  header.writeUInt32LE(4 + json.length + padding, 0);
  header.writeUInt32LE(json.length, 4);
  json.copy(header, 8);
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(header.length, 4);
  return Buffer.concat([prefix, header, Buffer.from(body)]);
}
