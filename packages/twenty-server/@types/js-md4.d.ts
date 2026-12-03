declare module 'js-md4' {
  type Md4Input = Uint8Array | number[] | ArrayBuffer | string;

  // The callable form falls back to crypto.createHash('md4'), which throws on
  // OpenSSL 3 builds without the legacy provider — only the pure-JS forms below
  // are safe to use.
  const md4: {
    (input: Md4Input): string;
    hex(input: Md4Input): string;
    array(input: Md4Input): number[];
    digest(input: Md4Input): number[];
    buffer(input: Md4Input): ArrayBuffer;
    arrayBuffer(input: Md4Input): ArrayBuffer;
  };

  export = md4;
}
