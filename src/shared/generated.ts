// Generated files are not written by the people (or agents) being measured, so both tools skip them.
// Recognised markers, in the first lines of a file: `// Code generated … DO NOT EDIT.` (the Go convention,
// used by protoc-gen-ts_proto, buf and others) and `@generated` (Facebook/Meta, protobuf-es, Relay, …).

const HEADER_BYTES = 1024;
const MARKER = /^\s*(\/\/|\/\*|\*)\s*(Code generated\b.*\bDO NOT EDIT\b|@generated\b)/m;

export const isGenerated = (text: string): boolean => MARKER.test(text.slice(0, HEADER_BYTES));
